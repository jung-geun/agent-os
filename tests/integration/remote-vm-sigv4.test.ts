import {test} from 'vitest';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,verify} from 'node:crypto';
import {awsUriEncode,signV4,signingKey} from '../../apps/control/src/remote-vm-aws.ts';
import {matchingFingerprints,parseConsoleHostKeys,parseXml,xmlItems,xmlText} from '../../apps/control/src/remote-vm-common.ts';
import {parseServiceAccountKey,serviceAccountAssertion} from '../../apps/control/src/remote-vm-gcp.ts';
import {keystoneV3} from '../../apps/control/src/remote-vm-openstack.ts';
import {sshFingerprint} from '../../apps/host-bridge/src/ssh.ts';
import {RemoteVmSshCidr} from '@agent-os/contracts/remote-vm';
import {cloudInitConsole} from './fake-cloud-common.ts';

/*
 * AWS SigV4 against AWS's published vectors (aws-c-auth signing test suite, the same cases as the original AWS SigV4 test suite):
 *   https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4/get-vanilla
 *   https://github.com/awslabs/aws-c-auth/tree/main/tests/aws-signing-test-suite/v4/post-x-www-form-urlencoded
 * and the signing-key derivation example of the AWS General Reference ("Examples of how to derive a signing key", secret
 * wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY, 20120215, us-east-1, iam).
 */
const example={accessKeyId:'AKIDEXAMPLE',secretAccessKey:'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',region:'us-east-1',service:'service'};

test('SigV4 get-vanilla vector from the AWS signing test suite',()=>{
 const signed=signV4({...example,method:'GET',url:new URL('https://example.amazonaws.com/'),headers:{Host:'example.amazonaws.com','X-Amz-Date':'20150830T123600Z'},body:''});
 assert.equal(signed.canonicalRequest,'GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
 assert.equal(signed.authorization,'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

test('SigV4 post-x-www-form-urlencoded vector (the shape of every EC2 Query API call)',()=>{
 const body='Param1=value1';
 const signed=signV4({...example,method:'POST',url:new URL('https://example.amazonaws.com/'),body,
  headers:{'Content-Type':'application/x-www-form-urlencoded',Host:'example.amazonaws.com','Content-Length':'13','X-Amz-Date':'20150830T123600Z','x-amz-content-sha256':createHash('sha256').update(body).digest('hex')}});
 assert.equal(signed.signature,'d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b');
 assert.match(signed.authorization,/SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date, /);
});

test('SigV4 signing key derivation example and RFC 3986 encoding',()=>{
 assert.equal(signingKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY','20120215','us-east-1','iam').toString('hex'),'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
 assert.equal(awsUriEncode('a b/c~d*é'),'a%20b%2Fc~d%2A%C3%A9');
 assert.equal(awsUriEncode('a/b',false),'a/b');
 // Query parameters are sorted after encoding.
 const signed=signV4({...example,method:'GET',url:new URL('https://example.amazonaws.com/?Param2=value2&Param1=value1'),headers:{host:'example.amazonaws.com','x-amz-date':'20150830T123600Z'},body:''});
 assert.equal(signed.canonicalRequest.split('\n')[2],'Param1=value1&Param2=value2');
 // get-vanilla-query-order-key-case from the same suite.
 assert.equal(signed.signature,'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
});

test('cloud-init host key blocks are read from prefixed console text, newest block wins',()=>{
 const key=(type:'ed25519'|'ec')=>{const {publicKey}=type==='ed25519'?generateKeyPairSync('ed25519'):generateKeyPairSync('ec',{namedCurve:'P-256'});const size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
  if(type==='ed25519'){const raw=publicKey.export({type:'spki',format:'der'}).subarray(-32);const blob=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),raw]).toString('base64');return {type:'ssh-ed25519',key:blob,fingerprint:sshFingerprint(blob)};}
  const point=publicKey.export({type:'spki',format:'der'}).subarray(-65),blob=Buffer.concat([size(19),Buffer.from('ecdsa-sha2-nistp256'),size(8),Buffer.from('nistp256'),size(65),point]).toString('base64');return {type:'ecdsa-sha2-nistp256',key:blob,fingerprint:sshFingerprint(blob)};};
 const old=key('ed25519'),ed=key('ed25519'),ec=key('ec');
 const text=cloudInitConsole('ec2: ',[old])+'reboot\n'+cloudInitConsole('[   15.2] cloud-init[901]: ',[ec,ed]);
 const parsed=parseConsoleHostKeys(text);
 assert.deepEqual(parsed.keys.map(item=>item.fingerprint),[ec.fingerprint,ed.fingerprint]);
 assert.equal(parsed.fingerprints.some(item=>item.fingerprint===old.fingerprint),false,'an earlier boot\'s keys are ignored');
 // Only fingerprints the live server presents count, ed25519 first.
 assert.deepEqual(matchingFingerprints(parsed,[{type:'ssh-ed25519',fingerprint:ed.fingerprint},{type:'ecdsa-sha2-nistp256',fingerprint:ec.fingerprint}]).map(item=>item.type),['ssh-ed25519','ecdsa-sha2-nistp256']);
 assert.deepEqual(matchingFingerprints(parsed,[{type:'ssh-ed25519',fingerprint:old.fingerprint}]),[]);
 // A fingerprints-only block (no KEYS) still yields fingerprints; an unterminated block yields nothing.
 const onlyFingerprints=parseConsoleHostKeys('-----BEGIN SSH HOST KEY FINGERPRINTS-----\n256 '+ed.fingerprint+' root@vm (ED25519)\n-----END SSH HOST KEY FINGERPRINTS-----\n');
 assert.deepEqual(onlyFingerprints.fingerprints,[{type:'ssh-ed25519',fingerprint:ed.fingerprint}]);
 assert.deepEqual(parseConsoleHostKeys('-----BEGIN SSH HOST KEY KEYS-----\nssh-ed25519 '+ed.key+'\n').fingerprints,[]);
});

test('small XML reader, GCP JWT assertion, Keystone URL and CIDR rules',()=>{
 const xml=parseXml('<?xml version="1.0"?><R xmlns="x"><set><item><a>1 &amp; 2</a></item><item><a><![CDATA[<b>]]></a></item></set><e/></R>');
 assert.deepEqual(xmlItems(xml,'R','set').map(item=>xmlText(item,'a')),['1 & 2','<b>']);
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const key=parseServiceAccountKey(JSON.stringify({type:'service_account',project_id:'demo-project-1',private_key_id:'k1',client_email:'vm@demo-project-1.iam.gserviceaccount.com',private_key:privateKey.export({type:'pkcs8',format:'pem'})}));
 const [header,claims,signature]=serviceAccountAssertion(key,'https://oauth2.googleapis.com/token',1_700_000_000).split('.');
 assert.deepEqual(JSON.parse(Buffer.from(header!,'base64url').toString()),{alg:'RS256',typ:'JWT',kid:'k1'});
 assert.deepEqual(JSON.parse(Buffer.from(claims!,'base64url').toString()),{iss:'vm@demo-project-1.iam.gserviceaccount.com',scope:'https://www.googleapis.com/auth/compute',aud:'https://oauth2.googleapis.com/token',iat:1_700_000_000,exp:1_700_003_600});
 assert.equal(verify('RSA-SHA256',Buffer.from(header+'.'+claims),publicKey,Buffer.from(signature!,'base64url')),true);
 assert.throws(()=>parseServiceAccountKey('{"type":"service_account","private_key":"not a key"}'),(error:Error)=>!error.message.includes('not a key'));
 assert.equal(keystoneV3('https://keystone.example:5000/'),'https://keystone.example:5000/v3');
 assert.equal(keystoneV3('https://keystone.example/identity/v3'),'https://keystone.example/identity/v3');
 assert.equal(RemoteVmSshCidr.safeParse('203.0.113.7/32').success,true);
 for(const bad of ['0.0.0.0/0','10.0.0.0/7','203.0.113.7','::/0','300.1.1.1/32'])assert.equal(RemoteVmSshCidr.safeParse(bad).success,false,bad);
});
