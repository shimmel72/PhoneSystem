import { z } from 'zod';

/**
 * How long a password set from now on must be.
 *
 * Twelve characters, for every password a person chooses or is given:
 * creating a login, an administrator setting one, changing your own, a reset
 * or welcome link. Only *new* passwords are held to it. Signing in checks a
 * password against its stored hash and nothing else, so somebody whose
 * existing password is shorter keeps signing in with it; they meet this rule
 * the next time they change it.
 */
export const NEW_PASSWORD_MIN = 12;

export const NEW_PASSWORD_MESSAGE = `Use at least ${NEW_PASSWORD_MIN} characters`;

/** The zod rule for a new password. */
export const newPassword = () => z.string().min(NEW_PASSWORD_MIN, NEW_PASSWORD_MESSAGE);
