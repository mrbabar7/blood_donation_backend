// What a name and a new password must look like, the same wherever they are set. Each check
// gives the key of the message for the person (utils/localizedMessages.js), or null.
const NAME = { min: 2, max: 60 };
const PASSWORD = { min: 8, max: 128 };

/** The name as it is stored: no spaces around it and one space between its parts. */
const cleanName = (value) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");

// Counted in characters as a person sees them typed, so an emoji is not two
const length = (value) => [...value].length;

function nameProblem(value) {
  const n = length(cleanName(value));
  if (n < NAME.min) return "nameTooShort";
  return n > NAME.max ? "nameTooLong" : null;
}

/** For a new password only: signing in with an older, shorter one keeps working. */
function newPasswordProblem(value) {
  if (typeof value !== "string" || length(value) < PASSWORD.min) return "passwordTooShort";
  return length(value) > PASSWORD.max ? "passwordTooLong" : null;
}

module.exports = { NAME, PASSWORD, cleanName, nameProblem, newPasswordProblem };
