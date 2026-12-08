import { describe, expect, it } from 'vitest';
import { rateLimitNetwork } from './network';

describe('rateLimitNetwork', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(rateLimitNetwork('198.51.100.7')).toBe('198.51.100.7');
  });

  it('keys IPv6 on the /64, however the address is written', () => {
    const net = rateLimitNetwork('2001:db8:1:2::a');
    expect(net).toBe('2001:db8:1:2::/64');
    expect(rateLimitNetwork('2001:0DB8:0001:0002:ffff:eeee:dddd:cccc')).toBe(net);
    expect(rateLimitNetwork('2001:db8:1:2:0:0:0:b')).toBe(net);
    expect(rateLimitNetwork('2001:db8:1:2::1%eth0')).toBe(net);
  });

  it('gives different /64s different keys', () => {
    expect(rateLimitNetwork('2001:db8:1:3::a')).not.toBe(rateLimitNetwork('2001:db8:1:2::a'));
  });

  it('handles "::" at the start, in the middle of the prefix, and loopback', () => {
    expect(rateLimitNetwork('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitNetwork('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });

  it('treats an IPv4-mapped IPv6 address as the IPv4 address', () => {
    expect(rateLimitNetwork('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });

  it('keeps anything it cannot parse as one lower-case key, never throwing', () => {
    expect(rateLimitNetwork('unknown')).toBe('unknown');
    expect(rateLimitNetwork('1:2:3:4:5:6:7:8:9')).toBe('1:2:3:4:5:6:7:8:9');
    expect(rateLimitNetwork('2001:DB8::1::2')).toBe('2001:db8::1::2');
  });
});
