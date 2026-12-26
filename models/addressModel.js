const mongoose = require("mongoose");

const AddressSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
    },
    phone: {
      type: String,
      required: [true, "Phone number is required"],
      trim: true,
    },
    province: {
      type: String,
      required: [true, "Province is required"],
      trim: true,
    },
    city: {
      type: String,
      required: [true, "City is required"],
      trim: true,
    },
    addressLine: {
      type: String,
      required: [true, "Detailed street address is required"],
      trim: true,
    },
    // The map pin or the place found for this address; only a distance made from it is ever shown
    coords: { latitude: { type: Number, default: null, min: -90, max: 90 }, longitude: { type: Number, default: null, min: -180, max: 180 } },
    // Filled in from the person's live location, or by hand; null for older addresses
    source: { type: String, enum: ["live", "manual", null], default: null },
    isPrimary: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true },
);

// Supports the paginated "My Addresses" list: owner filter + primary-first, newest-first,
// _id as the deterministic tie-breaker used by the cursor.
AddressSchema.index({ user: 1, isPrimary: -1, createdAt: -1, _id: -1 });

// module.exports = mongoose.model("Address", AddressSchema);
const addressModel = mongoose.model("Address", AddressSchema);
module.exports = addressModel;
