import { describe, expect, it } from 'vitest';
import {
  PROFILE_MISSING,
  PROFILE_NEXT_STEPS,
  profileStatus,
  referralRewardEligible,
} from './profile';

const named = { firstName: 'Ada', lastName: 'Obi' };
const phone = '+2348031234567';
const VERIFIED_AT = new Date('2026-12-07T10:00:00Z');

describe('profileStatus with requirePhoneVerified = false (today)', () => {
  const status = (user: Parameters<typeof profileStatus>[0]) =>
    profileStatus(user, { requirePhoneVerified: false });

  it('is complete with both names and a phone, verified or not', () => {
    const complete = { complete: true, missing: [], nextStep: 'none' };
    expect(status({ ...named, phone, phoneVerifiedAt: null })).toEqual(complete);
    expect(status({ ...named, phone, phoneVerifiedAt: VERIFIED_AT })).toEqual(complete);
  });

  it('lists what is missing in screen order and sends the user to complete the profile', () => {
    expect(status({ firstName: null, lastName: null, phone: null, phoneVerifiedAt: null })).toEqual(
      {
        complete: false,
        missing: ['firstName', 'lastName', 'phone'],
        nextStep: 'complete_profile',
      },
    );
    expect(status({ ...named, lastName: null, phone, phoneVerifiedAt: null })).toEqual({
      complete: false,
      missing: ['lastName'],
      nextStep: 'complete_profile',
    });
  });

  it('never returns phoneVerified or verify_phone', () => {
    const result = status({ ...named, phone, phoneVerifiedAt: null });
    expect(result.missing).not.toContain('phoneVerified');
    expect(result.nextStep).not.toBe('verify_phone');
  });

  it('treats an empty string like a missing value', () => {
    expect(status({ ...named, firstName: '', phone, phoneVerifiedAt: null }).missing).toEqual([
      'firstName',
    ]);
  });
});

describe('profileStatus with requirePhoneVerified = true (if Heritage turns it on)', () => {
  const status = (user: Parameters<typeof profileStatus>[0]) =>
    profileStatus(user, { requirePhoneVerified: true });

  it('an unverified phone is missing phoneVerified, and the next step is verify_phone', () => {
    expect(status({ ...named, phone, phoneVerifiedAt: null })).toEqual({
      complete: false,
      missing: ['phoneVerified'],
      nextStep: 'verify_phone',
    });
  });

  it('names come first: complete_profile while a name or the phone is missing', () => {
    expect(status({ ...named, firstName: null, phone: null, phoneVerifiedAt: null })).toEqual({
      complete: false,
      missing: ['firstName', 'phone', 'phoneVerified'],
      nextStep: 'complete_profile',
    });
  });

  it('is complete once the phone is verified', () => {
    expect(status({ ...named, phone, phoneVerifiedAt: VERIFIED_AT })).toEqual({
      complete: true,
      missing: [],
      nextStep: 'none',
    });
  });
});

describe('the contract enums keep every value, used or not', () => {
  it('missing can be firstName, lastName, phone or phoneVerified', () => {
    expect([...PROFILE_MISSING]).toEqual(['firstName', 'lastName', 'phone', 'phoneVerified']);
  });

  it('nextStep can be complete_profile, verify_phone or none', () => {
    expect([...PROFILE_NEXT_STEPS]).toEqual(['complete_profile', 'verify_phone', 'none']);
  });
});

describe('referralRewardEligible: needs a verified phone, and takes no setting that could relax it', () => {
  it('is false without phone_verified_at, even with a complete profile', () => {
    expect(referralRewardEligible({ ...named, phone, phoneVerifiedAt: null })).toBe(false);
  });

  it('is true with phone_verified_at', () => {
    expect(referralRewardEligible({ ...named, phone, phoneVerifiedAt: VERIFIED_AT })).toBe(true);
  });

  it('accepts no rules argument (REQUIRE_PHONE_VERIFIED cannot change it)', () => {
    expect(referralRewardEligible.length).toBe(1);
  });
});
