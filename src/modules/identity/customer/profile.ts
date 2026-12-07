/**
 * Whether a customer's profile is complete, and what is missing. Calculated, never stored.
 * The enums keep every value from the contract; phoneVerified and verify_phone are only returned
 * while REQUIRE_PHONE_VERIFIED is on.
 */

export const PROFILE_MISSING = ['firstName', 'lastName', 'phone', 'phoneVerified'] as const;
export const PROFILE_NEXT_STEPS = ['complete_profile', 'verify_phone', 'none'] as const;

export type ProfileMissing = (typeof PROFILE_MISSING)[number];
export type ProfileNextStep = (typeof PROFILE_NEXT_STEPS)[number];
export type ProfileStatus = {
  complete: boolean;
  missing: ProfileMissing[];
  nextStep: ProfileNextStep;
};

export type ProfileFacts = {
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
};

export type ProfileRules = { requirePhoneVerified: boolean };

const blank = (value: string | null) => value === null || value.trim() === '';

export const profileStatus = (user: ProfileFacts, rules: ProfileRules): ProfileStatus => {
  const missing: ProfileMissing[] = [];
  if (blank(user.firstName)) missing.push('firstName');
  if (blank(user.lastName)) missing.push('lastName');
  if (blank(user.phone)) missing.push('phone');
  if (rules.requirePhoneVerified && user.phoneVerifiedAt === null) missing.push('phoneVerified');

  const nextStep: ProfileNextStep =
    missing.length === 0
      ? 'none'
      : missing.some((item) => item !== 'phoneVerified')
        ? 'complete_profile'
        : 'verify_phone';
  return { complete: missing.length === 0, missing, nextStep };
};

/**
 * Referral rewards always need a verified phone. Deliberately takes no rules: REQUIRE_PHONE_VERIFIED
 * never relaxes this.
 */
export const referralRewardEligible = (user: ProfileFacts): boolean =>
  user.phoneVerifiedAt !== null;
