import { BlockList, isIP } from 'node:net';
import { AppError } from './errors.ts';

// Separate lists are essential: mapped IPv6 ranges in an IPv4 BlockList also match IPv4.
// IANA special-purpose registries, pinned 2026-11-01. Conservative denial of the
// IETF IPv6 protocol-assignment block includes Teredo, ORCHID and benchmarking.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
const global6 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked4.addSubnet(network, prefix, 'ipv4');
// IANA IPv6 unicast assignments: https://www.iana.org/assignments/ipv6-unicast-address-assignments/ipv6-unicast-address-assignments.csv
// An address inside 2000::/3 is not sufficient: 6bone and large reserved blocks
// remain in that aggregate. Newly allocated ranges require an explicit update.
for (const [network, prefix] of [
  ['2001:200::', 23], ['2001:400::', 23], ['2001:600::', 23], ['2001:800::', 22],
  ['2001:c00::', 23], ['2001:e00::', 23], ['2001:1200::', 23], ['2001:1400::', 22],
  ['2001:1800::', 23], ['2001:1a00::', 23], ['2001:1c00::', 22], ['2001:2000::', 19],
  ['2001:4000::', 23], ['2001:4200::', 23], ['2001:4400::', 23], ['2001:4600::', 23],
  ['2001:4800::', 23], ['2001:4a00::', 23], ['2001:4c00::', 23], ['2001:5000::', 20],
  ['2001:8000::', 19], ['2001:a000::', 20], ['2001:b000::', 20], ['2003::', 18],
  ['2400::', 12], ['2410::', 12], ['2600::', 12], ['2610::', 23], ['2620::', 23],
  ['2630::', 12], ['2800::', 12], ['2a00::', 12], ['2a10::', 12], ['2c00::', 12],
] as const) global6.addSubnet(network, prefix, 'ipv6');
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blocked6.addSubnet(network, prefix, 'ipv6');

export function assertPublicEndpointAddresses(addresses: readonly string[]): void {
  if (!addresses.length || addresses.some(address => {
    const family = isIP(address);
    if (family === 4) return blocked4.check(address, 'ipv4');
    // The positive allocation check also rejects mapped, compatible, NAT64,
    // discard, local, multicast and future/unallocated IPv6 address space.
    if (family === 6) return address.includes('%') || !global6.check(address, 'ipv6') || blocked6.check(address, 'ipv6');
    return true;
  })) throw new AppError('invalid_input', 'Endpoint DNS must resolve exclusively to public addresses');
}
