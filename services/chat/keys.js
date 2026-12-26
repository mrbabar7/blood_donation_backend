// The name of a conversation in the shared chat API.
//   r_<requestId>       a donor and a seeker about one blood request
//   s_<conversationId>  a person and an organization, seen by the person
//   o_<conversationId>  the same conversation, seen by the organization's staff
// The side is part of the name, so someone who is both a requester and staff never
// changes identity by opening a conversation from another mode.
const KEY = /^([rso])_([a-f0-9]{24})$/i;

function parse(key) {
  const m = KEY.exec(String(key || ""));
  return m ? { prefix: m[1].toLowerCase(), id: m[2].toLowerCase() } : null;
}
const ofRequest = (id) => `r_${id}`;
const ofService = (id, side) => `${side === "org" ? "o" : "s"}_${id}`;

module.exports = { parse, ofRequest, ofService };
