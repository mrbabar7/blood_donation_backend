const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;
const userModel = require("../models/userMode");
const { cleanEmail } = require("../utils/emailCodes");
const { sendTemplate } = require("../email-sender/mailer");
const { callbackUrl } = require("./googleSignIn");
const dotenv = require("dotenv");

dotenv.config();

const getGooglePhotoUrl = (profile) => {
  const raw =
    profile && profile.photos && profile.photos[0] && profile.photos[0].value;
  if (!raw || typeof raw !== "string" || !/^https:\/\//i.test(raw)) return "";
  return raw.replace(/=s\d+(-c)?$/i, "=s400-c");
};

// Google compares this address, letter by letter, with the ones registered for the client.
if (callbackUrl()) console.log(`Google sign-in returns to ${callbackUrl()}`);
else console.error("Google sign-in is off: GOOGLE_CALLBACK_URL must be this server's full address, ending in /api/auth/google/callback.");

passport.use(
  new GoogleStrategy(
    {
      clientID: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      callbackURL: callbackUrl() || undefined,
      proxy: true,
    },
    async (accessToken, refreshToken, profile, done) => {
      try {
        // Only an address that Google itself has confirmed may find or create an account.
        const email = cleanEmail(profile.emails?.[0]?.value);
        const confirmed = profile._json?.email_verified ?? profile.emails?.[0]?.verified;
        if (!email || (confirmed !== true && confirmed !== "true")) return done(null, false);

        let user =
          (await userModel.findOne({ googleId: profile.id })) ||
          (await userModel.findOne({ email }));

        const googlePhoto = getGooglePhotoUrl(profile);

        if (user) {
          let dirty = false;
          if (!user.googleId) {
            // Nobody had proved this address was theirs, so a password chosen before
            // now may belong to someone else and must stop working.
            if (!user.isVerified) user.password = undefined;
            user.googleId = profile.id;
            user.isVerified = true;
            dirty = true;
          }

          if (!user.profilePicture && googlePhoto) {
            user.profilePicture = googlePhoto;
            dirty = true;
          }
          if (dirty) await user.save();
          return done(null, user);
        }

        user = await userModel.create({
          name: profile.displayName || email.split("@")[0],
          email,
          profilePicture: googlePhoto,
          googleId: profile.id,
          authProvider: "google",
          isVerified: true,
        });

        user.isNewGoogleUser = true;
        sendTemplate(user.email, "welcome", { name: user.name }, "en");
        require("../controllers/notificationController").createNotification({
          userId: user._id,
          title: "Welcome to Blood Donation",
          message:
            "Your account is ready. Find donors, post an emergency request, or register as a donor to help save lives.",
          link: "/(tabs)/home",
          emailCopy: false,
        });

        return done(null, user);
      } catch (err) {
        console.error("Passport Google Strategy Error:", err);
        return done(err, null);
      }
    },
  ),
);

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try {
    const user = await userModel.findById(id);
    done(null, user);
  } catch (err) {
    done(err, null);
  }
});
