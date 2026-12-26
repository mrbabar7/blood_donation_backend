const mongoose = require("mongoose");

// Custom staff roles created from the dashboard (Team & roles > Roles).
// The four built-in roles live in config/adminPermissions.js and can't be edited.
const roleSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, lowercase: true, trim: true, match: /^[a-z0-9_]{3,40}$/ },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, default: "", maxlength: 240 },
    permissions: { type: [String], default: [] },
    // Saved since suspending and monitoring organizations became permissions of their own
    // (config/adminPermissions.js).
    organizationsSplit: { type: Boolean, default: false },
    createdBy: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Role", roleSchema);
