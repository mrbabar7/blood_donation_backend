const mongoose = require("mongoose");

// Admin edits to a built-in email template, per language. Missing document = built-in default.
const schema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 60 },
    lang: { type: String, enum: ["en", "ur"], required: true },
    enabled: { type: Boolean, default: true },
    subject: { type: String, default: "", trim: true, maxlength: 200 },
    // Sanitised HTML placed inside the branded email shell. Empty = keep the default body.
    bodyHtml: { type: String, default: "", maxlength: 60000 },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true }
);
schema.index({ key: 1, lang: 1 }, { unique: true });

module.exports = mongoose.model("EmailTemplateOverride", schema);
