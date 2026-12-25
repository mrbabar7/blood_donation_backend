// The one phone rule for contact numbers. Accepts the usual local and international
// spellings ("0300 1234567", "+92 300 1234567", "(042) 111-222-333").
function validatePhone(raw) {
  const phone = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!phone) return { error: "Phone number is required." };
  if (!/^[+()\-\s\d]{7,20}$/.test(phone) || phone.replace(/\D/g, "").length < 7) {
    return { error: "Enter a valid phone number." };
  }
  return { value: phone };
}

module.exports = { validatePhone };
