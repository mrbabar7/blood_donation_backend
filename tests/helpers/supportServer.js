// One copy of the live server for tests/supportAvailability.db.test.js, run as its own process
// so that a test can start several and stop one abruptly.
const mongoose = require("mongoose");
const http = require("node:http");
(async () => {
  require("../../services/adminRealtime");
  await mongoose.connect(process.env.TEST_MONGO, { dbName: "support" });
  await require("../../models/supportCallModel").syncIndexes();
  const server = http.createServer();
  require("../../services/socketService").initSocket(server);
  process.on("message", (m) => require("../../services/supportCallService").endForUser(m.deleted));
  server.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
})();
