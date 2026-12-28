const mongoose = require("mongoose");
const Address = require("../../models/addressModel");
const { validCoord } = require("../../utils/geo");
const { checkPlace, isUnreadableAddress } = require("../../services/places");
const { localize } = require("../../utils/localizedMessages");
const { validatePhone } = require("../../utils/phone");

/** The place of the address on the map, or empty: it is never kept from another address. */
const coordsOf = (body) => {
  const { latitude, longitude } = (body && body.coords) || {};
  return validCoord(latitude, longitude) ? { latitude, longitude } : { latitude: null, longitude: null };
};
const sourceOf = (body) => (["live", "manual"].includes(body.source) ? body.source : null);
const refuse = (req, res, field) =>
  res.status(400).json({ success: false, field, message: localize(req, { province: "provinceNotListed", city: "cityNotListed", addressLine: "addressNotReadable", phone: "phoneNotValid" }[field]) });
const EDITABLE = ["fullName", "phone", "province", "city", "addressLine"];

// 1. Add New Address
// Automatically makes the newly added address the Primary / Selected address
exports.addAddress = async (req, res) => {
  try {
    const { fullName, phone, province, city, addressLine } = req.body;

    if (!fullName || !phone || !province || !city || !addressLine) {
      return res.status(400).json({
        success: false,
        message:
          "Please provide all required fields (Name, Phone, Province, City, Address)",
      });
    }

    if (validatePhone(phone).error) return refuse(req, res, "phone");
    const place = await checkPlace(province, city);
    if (!place.ok) return refuse(req, res, place.field);
    if (isUnreadableAddress(addressLine)) return refuse(req, res, "addressLine");

    // Create new address and mark it as primary automatically
    const newAddress = new Address({
      user: req.user.id,
      fullName,
      phone,
      province: place.province,
      city: place.city,
      addressLine,
      coords: coordsOf(req.body),
      source: sourceOf(req.body),
      isPrimary: true,
    });

    await newAddress.save();
    // The others only once this one is kept: a failed save must not leave the person without a primary
    await Address.updateMany(
      { user: req.user.id, _id: { $ne: newAddress._id } },
      { $set: { isPrimary: false } },
    );

    res.status(201).json({
      success: true,
      message: "Address added successfully and set as primary.",
      data: newAddress,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 2. Get Addresses of Authenticated User
// - Without `limit`: the full list (profile count, directories city, request address, ...).
// - With `limit` (1-50): stable cursor pagination, primary first then newest first,
//   `_id` as the deterministic tie-breaker. Ownership always comes from the token.
const MAX_ADDRESS_PAGE = 50;

const encodeAddressCursor = (a) =>
  Buffer.from(
    JSON.stringify({ p: a.isPrimary ? 1 : 0, c: new Date(a.createdAt).getTime(), i: String(a._id) }),
  ).toString("base64url");

const decodeAddressCursor = (raw) => {
  try {
    const o = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    if ((o.p !== 0 && o.p !== 1) || !Number.isFinite(o.c) || !mongoose.isValidObjectId(o.i)) return null;
    return { p: o.p === 1, c: new Date(o.c), i: new mongoose.Types.ObjectId(o.i) };
  } catch {
    return null;
  }
};

exports.getUserAddresses = async (req, res) => {
  try {
    const owner = req.user.id;
    const rawLimit = req.query.limit;

    if (rawLimit === undefined) {
      const addresses = await Address.find({ user: owner }).sort({
        isPrimary: -1, // Primary address will always appear first
        createdAt: -1,
      });
      return res.status(200).json({
        success: true,
        count: addresses.length,
        data: addresses,
      });
    }

    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 10, 1), MAX_ADDRESS_PAGE);
    const filter = { user: owner };

    if (req.query.cursor) {
      const cur = decodeAddressCursor(req.query.cursor);
      if (!cur) {
        return res.status(400).json({ success: false, message: "Invalid cursor." });
      }
      // Everything strictly after the cursor in (isPrimary desc, createdAt desc, _id desc).
      filter.$or = [
        { isPrimary: { $lt: cur.p } },
        { isPrimary: cur.p, createdAt: { $lt: cur.c } },
        { isPrimary: cur.p, createdAt: cur.c, _id: { $lt: cur.i } },
      ];
    }

    const rows = await Address.find(filter)
      .sort({ isPrimary: -1, createdAt: -1, _id: -1 })
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;

    // Total only on the first page (cursor-less) — later pages don't need it.
    const body = {
      success: true,
      data,
      hasMore,
      nextCursor: hasMore ? encodeAddressCursor(data[data.length - 1]) : null,
    };
    if (!req.query.cursor) {
      body.count = await Address.countDocuments({ user: owner });
    }
    res.status(200).json(body);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 3. Set Specific Address as Primary / Selected
exports.setPrimaryAddress = async (req, res) => {
  try {
    const { id } = req.params;

    // Verify ownership
    const targetAddress = await Address.findOne({ _id: id, user: req.user.id });
    if (!targetAddress) {
      return res.status(404).json({
        success: false,
        message: "Address not found or unauthorized.",
      });
    }

    // Reset all user addresses to non-primary
    await Address.updateMany(
      { user: req.user.id },
      { $set: { isPrimary: false } },
    );

    // Set target address as primary
    targetAddress.isPrimary = true;
    await targetAddress.save();

    res.status(200).json({
      success: true,
      message: "Primary address updated successfully.",
      data: targetAddress,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 4. Update Existing Address
exports.updateAddress = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const set = Object.fromEntries(EDITABLE.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
    // An address saved before the list changed can still have its other parts edited
    if (set.province !== undefined || set.city !== undefined || set.addressLine !== undefined || set.phone !== undefined) {
      const current = await Address.findOne({ _id: id, user: req.user.id }).select("province city addressLine phone").lean();
      if (!current) return res.status(404).json({ success: false, message: "Address record not found or unauthorized." });
      const next = { ...current, ...set };
      if (next.phone !== current.phone && validatePhone(next.phone).error) return refuse(req, res, "phone");
      if (next.province !== current.province || next.city !== current.city) {
        const place = await checkPlace(next.province, next.city);
        if (!place.ok) return refuse(req, res, place.field);
        Object.assign(set, { province: place.province, city: place.city });
      }
      if (next.addressLine !== current.addressLine && isUnreadableAddress(next.addressLine)) return refuse(req, res, "addressLine");
      if (body.source !== undefined) set.source = sourceOf(body);
    }
    if (body.coords !== undefined || ["province", "city", "addressLine"].some((k) => k in set)) set.coords = coordsOf(body);

    const updatedAddress = await Address.findOneAndUpdate(
      { _id: id, user: req.user.id },
      { $set: set },
      { new: true, runValidators: true },
    );

    if (!updatedAddress) {
      return res.status(404).json({
        success: false,
        message: "Address record not found or unauthorized.",
      });
    }

    res.status(200).json({
      success: true,
      message: "Address updated successfully.",
      data: updatedAddress,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 5. Delete Address
// If deleted address was primary, automatically promotes the latest remaining address
exports.deleteAddress = async (req, res) => {
  try {
    const { id } = req.params;

    const deletedAddress = await Address.findOneAndDelete({
      _id: id,
      user: req.user.id,
    });

    if (!deletedAddress) {
      return res.status(404).json({
        success: false,
        message: "Address record not found or unauthorized.",
      });
    }

    // If deleted address was primary, select the most recent remaining address as primary
    if (deletedAddress.isPrimary) {
      const latestAddress = await Address.findOne({ user: req.user.id }).sort({
        createdAt: -1,
      });

      if (latestAddress) {
        latestAddress.isPrimary = true;
        await latestAddress.save();
      }
    }

    res.status(200).json({
      success: true,
      message: "Address deleted successfully.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 6. Get Current Primary / Active Address (Helper endpoint for Blood Request validation)
exports.getPrimaryAddress = async (req, res) => {
  try {
    const primaryAddress = await Address.findOne({
      user: req.user.id,
      isPrimary: true,
    });

    if (!primaryAddress) {
      return res.status(404).json({
        success: false,
        hasAddress: false,
        message: "No primary address found. Please add an address first.",
      });
    }

    res.status(200).json({
      success: true,
      hasAddress: true,
      data: primaryAddress,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
