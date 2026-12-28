const Joi = require("joi");
const { cleanEmail } = require("../utils/emailCodes");
const { cleanName, nameProblem, newPasswordProblem } = require("../utils/accountRules");
const { localize } = require("../utils/localizedMessages");

const refuse = (req, res, field, key) =>
  res.status(400).json({ success: false, field, message: localize(req, key) });

// A new address must also end in a domain that exists, which catches most typing mistakes
const newEmail = (value) => {
  const email = cleanEmail(value);
  return email && !Joi.string().email().validate(email).error ? email : null;
};

const validateSignup = (req, res, next) => {
  const { name, email, password } = req.body || {};
  const badName = nameProblem(name);
  if (badName) return refuse(req, res, "name", badName);
  const address = newEmail(email);
  if (!address) return refuse(req, res, "email", "emailInvalid");
  const badPassword = newPasswordProblem(password);
  if (badPassword) return refuse(req, res, "password", badPassword);
  req.body = { name: cleanName(name), email: address, password };
  next();
};

// Says nothing about the length of the password: it may be older than today's rules
const validateLogin = (req, res, next) => {
  const { email, password } = req.body || {};
  const address = cleanEmail(email);
  if (!address) return refuse(req, res, "email", "emailInvalid");
  if (typeof password !== "string" || !password) return refuse(req, res, "password", "passwordRequired");
  req.body = { ...req.body, email: address, password };
  next();
};

module.exports = { validateSignup, validateLogin };
