const { changePassword } = require("../accountController/userController");

// The older address for changing a password. It follows the same rules as /user/change-password.
module.exports = (req, res) => {
  req.body = { currentPassword: req.body?.oldPassword, newPassword: req.body?.newPassword };
  return changePassword(req, res);
};
