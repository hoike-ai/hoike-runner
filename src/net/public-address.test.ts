import { describe, it, expect, afterEach } from 'vitest';
import { assertPublicHttpUrl, isPublicAddress, PublicAddressError, type LookupAll } from './public-address.js';

// The SSRF guard's address table. Every address a customer's URL can point Chrome at is either on the public internet or refused.

describe('isPublicAddress: IPv4', () => {
  it.each([
    ['0.0.0.0', 'this network'],
    ['0.1.2.3', 'this network (0.0.0.0/8)'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['100.64.0.1', 'CGNAT'],
    ['100.127.255.254', 'CGNAT'],
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback'],
    ['169.254.169.254', 'link-local (instance metadata)'],
    ['169.254.0.1', 'link-local'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['192.0.2.10', 'documentation'],
    ['192.88.99.1', '6to4 relay anycast'],
    ['192.168.1.1', 'private'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.7', 'documentation'],
    ['203.0.113.9', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
  ])('refuses %s (%s)', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '169.253.255.255', '223.255.255.255'])(
    'allows %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );

  it.each([
    ['2130706433', 'decimal 127.0.0.1'],
    ['0x7f000001', 'hex 127.0.0.1'],
    ['0177.0.0.1', 'octal first part'],
    ['127.1', 'short form'],
    ['0x7f.1', 'short hex form'],
    ['2852039166', 'decimal 169.254.169.254'],
    ['0xa9.0xfe.0xa9.0xfe', 'hex dotted 169.254.169.254'],
    ['017700000001', 'octal whole'],
    ['167772161', 'decimal 10.0.0.1'],
  ])('reads the non-dotted form %s as an address and refuses it (%s)', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it('reads a decimal form of a public address as public', () => {
    expect(isPublicAddress('134744072')).toBe(true); // 8.8.8.8
  });
});

describe('isPublicAddress: IPv6', () => {
  it.each([
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback, long form'],
    ['[::1]', 'loopback in brackets'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback in hex'],
    ['::ffff:169.254.169.254', 'IPv4-mapped metadata'],
    ['::ffff:10.1.2.3', 'IPv4-mapped private'],
    ['::127.0.0.1', 'IPv4-compatible (deprecated)'],
    ['::ffff:0:127.0.0.1', 'IPv4-translated (SIIT)'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 of 169.254.169.254'],
    ['64:ff9b::127.0.0.1', 'NAT64 of loopback'],
    ['64:ff9b::10.0.0.1', 'NAT64 of private'],
    ['64:ff9b:1::1', 'local-use NAT64'],
    ['100::1', 'discard'],
    ['2001::1', 'Teredo'],
    ['2001:db8::1', 'documentation'],
    ['2001:10::1', 'ORCHID'],
    ['2002:7f00:1::1', '6to4 of loopback'],
    ['2002:a9fe:a9fe::1', '6to4 of metadata'],
    ['2002:808:808::1', '6to4, even of a public address (deprecated, and it tunnels)'],
    ['fc00::1', 'ULA'],
    ['fd00:ec2::254', 'ULA (EC2 metadata over IPv6)'],
    ['fe80::1', 'link-local'],
    ['fe80::1%en0', 'link-local with a zone'],
    ['fec0::1', 'site-local (deprecated)'],
    ['ff02::1', 'multicast'],
    ['3fff::1', 'documentation (3fff::/20)'],
    ['4000::1', 'outside global unicast'],
  ])('refuses %s (%s)', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888', '[2606:4700:4700::1111]', '::ffff:8.8.8.8', '64:ff9b::808:808'])('allows %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
});

describe('isPublicAddress: not an address', () => {
  it.each(['', 'localhost', 'example.com', '1.2.3.4.5', '256.0.0.1', '1.2.3.256', '0x1g.0.0.1', '08.0.0.1', '::ffff:1.2.3', ':::1', '1::2::3', 'fe80::1%', ' 8.8.8.8', '4294967296'])(
    'refuses %j',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(false);
    },
  );
});

describe('isPublicAddress: HOIKE_DENY_CIDRS', () => {
  const saved = process.env['HOIKE_DENY_CIDRS'];
  afterEach(() => {
    if (saved === undefined) delete process.env['HOIKE_DENY_CIDRS'];
    else process.env['HOIKE_DENY_CIDRS'] = saved;
  });

  it('refuses the deployment\'s own networks, IPv4 and IPv6', () => {
    process.env['HOIKE_DENY_CIDRS'] = '52.10.0.0/16, 2600:1f14:abc::/48';
    expect(isPublicAddress('52.10.3.4')).toBe(false);
    expect(isPublicAddress('::ffff:52.10.3.4')).toBe(false);
    expect(isPublicAddress('2600:1f14:abc:1::5')).toBe(false);
    expect(isPublicAddress('52.11.0.1')).toBe(true);
    expect(isPublicAddress('2600:1f14:abd::5')).toBe(true);
  });

  it('refuses everything when the list cannot be read, rather than guarding less', () => {
    process.env['HOIKE_DENY_CIDRS'] = '198.51.100.0/24,not-a-cidr';
    expect(isPublicAddress('8.8.8.8')).toBe(false);
  });
});

describe('assertPublicHttpUrl', () => {
  const table = (answers: Record<string, string[]>): LookupAll => async (host) => {
    const a = answers[host];
    if (a === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  const lookup = table({
    'staging.acme.com': ['93.184.216.34', '2606:2800:220:1::1'],
    'mixed.acme.com': ['93.184.216.34', '10.0.0.5'],
    'internal.acme.com': ['172.20.1.1'],
    'v6only.acme.com': ['fd12::1'],
    'empty.acme.com': [],
  });
  const refusal = async (url: string): Promise<PublicAddressError> => {
    try {
      await assertPublicHttpUrl(url, { lookup });
    } catch (err) {
      expect(err).toBeInstanceOf(PublicAddressError);
      expect((err as PublicAddressError).code).toBe('env_not_public');
      return err as PublicAddressError;
    }
    throw new Error(`${url} was not refused`);
  };

  it('allows an http(s) URL whose every address is public', async () => {
    await expect(assertPublicHttpUrl('https://staging.acme.com/app?x=1', { lookup })).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl('http://staging.acme.com:8080/', { lookup })).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl('https://8.8.8.8/', { lookup })).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl('https://[2606:4700:4700::1111]/', { lookup })).resolves.toBeUndefined();
  });

  it('refuses when any one address is not public (a name with a private address among public ones)', async () => {
    const err = await refusal('https://mixed.acme.com/');
    expect(err.message).toMatch(/mixed\.acme\.com/);
    expect(err.message).not.toMatch(/10\.0\.0\.5/); // an internal address is never echoed back
  });

  it.each([
    'https://internal.acme.com/', 'https://v6only.acme.com/', 'https://empty.acme.com/', 'https://nowhere.acme.com/',
    'http://127.0.0.1:3000/', 'http://2130706433/', 'http://0x7f000001/', 'http://127.1/', 'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[fd00:ec2::254]/',
    'http://localhost:5040/', 'http://app.localhost/', 'http://LOCALHOST./',
  ])('refuses %s', async (url) => {
    await refusal(url);
  });

  it.each(['ftp://staging.acme.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'ws://staging.acme.com/', 'not a url', ''])(
    'refuses a URL that is not http(s): %j',
    async (url) => {
      await refusal(url);
    },
  );

  it('refuses credentials in the URL', async () => {
    await refusal('https://user:pass@staging.acme.com/');
    await refusal('https://user@staging.acme.com/');
  });

  it('asks the resolver for every address of the host', async () => {
    const asked: string[] = [];
    await assertPublicHttpUrl('https://Staging.Acme.com./', { lookup: async (host) => { asked.push(host); return [{ address: '93.184.216.34', family: 4 }]; } });
    expect(asked).toEqual(['staging.acme.com']);
  });

  it('refuses a loopback name with the default resolver too', async () => {
    await expect(assertPublicHttpUrl('http://localhost/')).rejects.toMatchObject({ code: 'env_not_public' });
  });
});
