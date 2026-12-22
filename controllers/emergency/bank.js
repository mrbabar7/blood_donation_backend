const BloodBankModel = require("../../models/bankModel");
const { resolveImageField, deleteStoredImage, ImageUploadError } = require("../../utils/imageUpload");
const { validateDirectoryInput, errorMessage, pick } = require("../../utils/directoryValidation");
const { isLegacyBloodBank, isPublicBloodBank, LEGACY_MESSAGE } = require("../../services/organizations/listing");

// Fields an owner may write on update. `stock` is the stock-only PUT from manage-stock.
// Anything else (isVerified, user, formType, the removed whatsapp field...) is ignored.
const WRITABLE = ["name", "orgType", "timing", "operatingDays", "image", "open24h", "openMinutes", "closeMinutes", "stock"];

const sendInvalid = (res, errors) =>
  res.status(400).json({ success: false, message: errorMessage(errors), errors });

// New blood banks register through Other Services (organization applications) and the
// blood bank review. The old form no longer creates listings.
const registerBank = async (_req, res) => {
  return res.status(410).json({
    success: false,
    code: "USE_ORGANIZATION_REGISTRATION",
    message: "Blood banks now register under Other Services, where our team verifies each one before it goes live.",
  });
};

// Fetch all blood bank facilities registered by the authenticated user
const getBankByEmail = async (req, res) => {
  try {
    const type = req.query.type || "bloodbank";

    const data = await BloodBankModel.find({
      user: req.user.id,
      formType: type,
    }).sort({ createdAt: -1 }).lean();

    // Legacy listings are hidden until the owner registers again; the app explains why.
    const withState = data.map((b) => ({
      ...b,
      isLegacy: isLegacyBloodBank(b),
      isPublic: isPublicBloodBank(b),
      ...(isLegacyBloodBank(b) ? { legacyNotice: LEGACY_MESSAGE } : {}),
    }));
    res.json({ success: true, count: withState.length, data: withState });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Update a specific blood bank facility owned by the user
const updateBank = async (req, res) => {
  try {
    const existing = await BloodBankModel.findOne({ _id: req.params.id, user: req.user.id });
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Blood bank record not found or unauthorized.",
      });
    }

    // A verified listing shows what the review checked, so only its stock can change here.
    if (!isLegacyBloodBank(existing)) {
      const extra = Object.keys(req.body || {}).filter((k) => k !== "stock");
      if (extra.length) {
        return res.status(409).json({
          success: false,
          code: "MANAGED_BY_ORGANIZATION",
          message: "This blood bank's details were verified by our team. Only its stock can be updated here.",
        });
      }
    }

    // A branch that counts units in the organization's inventory (F6) shows levels worked
    // out from its stock, so they can't be typed here.
    if (existing.branchId && req.body && req.body.stock !== undefined) {
      if (await require("../../services/organizations/inventory").usesInventory(existing.branchId)) {
        return res.status(409).json({
          success: false,
          code: "USES_INVENTORY",
          message: "This branch counts its blood units, so its levels follow its stock. Update the inventory instead.",
        });
      }
    }

    // Same validation as create, but only for the field groups actually sent
    // (the stock-only PUT from manage-stock sends none of them).
    const check = validateDirectoryInput(req.body, { isUpdate: true });
    if (!check.ok) return sendInvalid(res, check.errors);
    const updateBody = { ...pick(req.body, WRITABLE), ...check.clean };
    // Only touches the field when the app actually sent a new photo (a fresh
    // base64 data URI) or an explicit clear — otherwise leaves it untouched.
    // (Also covers the stock-only PUT from manage-stock, which never sends `image`.)
    const resolvedImage = await resolveImageField(req.body.image, existing.image, "bloodbank");
    if (resolvedImage !== undefined) updateBody.image = resolvedImage;
    else delete updateBody.image;

    if (updateBody.stock !== undefined) updateBody.stockUpdatedAt = new Date();
    const updated = await BloodBankModel.findByIdAndUpdate(existing._id, { $set: updateBody }, {
      new: true,
      runValidators: true,
    });
    if (updated && updated.organizationId && updateBody.stock !== undefined) {
      await require("../../services/organizations/activity").record({
        organizationId: updated.organizationId,
        branchId: updated.branchId,
        type: "stock_updated",
        actor: { _id: req.user.id || req.user._id, name: req.user.name },
        data: { low: (updated.stock || []).filter((x) => x.level === "low" || x.level === "none").map((x) => x.bloodGroup) },
      });
      require("../../services/organizations/listing").clearDirectoryCaches();
    }

    res.json({ success: true, data: updated });
  } catch (error) {
    if (error instanceof ImageUploadError || error.name === "ValidationError") {
      return res.status(400).json({ success: false, message: error.message });
    }
    res.status(500).json({ success: false, message: error.message });
  }
};

// Delete a specific blood bank facility owned by the user
const deleteBank = async (req, res) => {
  try {
    const own = await BloodBankModel.findOne({ _id: req.params.id, user: req.user.id }).select("organizationId").lean();
    if (own && !isLegacyBloodBank(own)) {
      return res.status(409).json({
        success: false,
        code: "MANAGED_BY_ORGANIZATION",
        message: "A verified blood bank can't be deleted here. Contact our team.",
      });
    }
    const deleted = await BloodBankModel.findOneAndDelete({
      _id: req.params.id,
      user: req.user.id,
      organizationId: null,
    });

    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Blood bank record not found or unauthorized.",
      });
    }

    if (deleted.image) {
      await deleteStoredImage(deleted.image);
    }

    res.json({ success: true, message: "Blood bank deleted successfully." });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = { registerBank, getBankByEmail, updateBank, deleteBank };
