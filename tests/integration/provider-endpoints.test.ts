import {describe,expect,it} from 'vitest';
import {assertPublicEndpointAddresses} from '../../packages/contracts/src/public-network.ts';

describe('qualified public provider addresses',()=>{
 it('keeps public IPv4 reachable despite the separate mapped-IPv6 prohibition',()=>{
  const admitted=['162.159.140.245','172.66.0.243','2606:4700:4700::1111'];
  assertPublicEndpointAddresses(admitted);
  for(const blocked of ['127.0.0.1','10.0.0.1','192.168.1.50','169.254.169.254','198.18.0.1','192.88.99.2','::ffff:162.159.140.245','::1','fc00::1','fe80::1','64:ff9b::a00:1','64:ff9b:1::1','100:0:0:1::1','2001:2::1','2001:20::1','2001:db8::1','2001:1000::1','2002:0808:0808::1','2d00::1','3000::1','3ffe::1','3fff::1','5f00::1','4000::1','2606:4700:4700::1111%lo0'])expect(()=>assertPublicEndpointAddresses([...admitted,blocked])).toThrow('exclusively to public addresses');
 });
 it('rejects empty and malformed answer sets',()=>{
  for(const addresses of [[],['not-an-address'],['8.8.8.8','127.0.0.1']])expect(()=>assertPublicEndpointAddresses(addresses)).toThrow('exclusively to public addresses');
 });
});
