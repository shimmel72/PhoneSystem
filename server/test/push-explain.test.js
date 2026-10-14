import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * What a push failure means, in words somebody can act on.
 *
 * Each case is the message the portal really records for that failure --
 * see FcmPush.send, FcmPush's access token, and deliver() in
 * services/push-provider.js -- so a reworded message there fails here
 * rather than silently losing its explanation on the phone.
 */
const { explainPushError } = await import('../src/services/push-provider.js');

test('a portal that cannot read its Firebase key is told to fix the key and restart', () => {
  assert.match(explainPushError('no push driver configured for android'), /FCM_SERVICE_ACCOUNT.*restart the portal/s);
});

test('a key Google will not accept is named as the key', () => {
  assert.match(
    explainPushError('Google would not issue an access token: invalid_grant'),
    /refused the phone system's Firebase key/,
  );
});

test('an app and a phone system set up with two Firebase projects are told so', () => {
  assert.match(explainPushError('Google refused the push: SenderId mismatch'), /different Firebase project/);
  assert.match(
    explainPushError('Google refused the push: The registration token is not a valid FCM registration token'),
    /different Firebase project/,
  );
});

test('a token Google retired sends the person to open the app', () => {
  assert.match(explainPushError('Google refused the push: Requested entity was not found.'), /Open the app/);
  assert.match(explainPushError('Google refused the push: UNREGISTERED'), /Open the app/);
});

test('a server that cannot reach Google is told which hosts it needs', () => {
  assert.match(explainPushError('fetch failed'), /fcm\.googleapis\.com/);
  assert.match(explainPushError('getaddrinfo ENOTFOUND oauth2.googleapis.com'), /firewall, DNS/);
});

test('a refusal nobody has seen before keeps Google\'s own words and adds nothing', () => {
  assert.equal(explainPushError('Google refused the push: something new'), null);
  assert.equal(explainPushError(''), null);
  assert.equal(explainPushError(null), null);
});
