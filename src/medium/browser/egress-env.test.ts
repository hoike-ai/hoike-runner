import { describe, it, expect } from 'vitest';
import { AgentBrowserCli, egressLaunchEnv, type ExecFn } from './cli.js';

// Every browser Hoʻike starts goes through the egress proxy when HOIKE_EGRESS_PROXY is set.

describe('egressLaunchEnv', () => {
  it('is empty without HOIKE_EGRESS_PROXY', () => {
    expect(egressLaunchEnv({})).toEqual({});
    expect(egressLaunchEnv({ HOIKE_EGRESS_PROXY: ' ' })).toEqual({});
  });

  it('sends everything through the proxy, loopback included, and keeps WebRTC off direct UDP', () => {
    expect(egressLaunchEnv({ HOIKE_EGRESS_PROXY: 'http://egress:4750' })).toEqual({
      AGENT_BROWSER_PROXY: 'http://egress:4750',
      AGENT_BROWSER_PROXY_BYPASS: '<-loopback>',
      AGENT_BROWSER_ARGS: '--disable-features=Translate,IsolateSandboxedIframes\n--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    });
  });

  it('refuses a value that is not a proxy URL, so no browser starts without it', () => {
    for (const bad of ['egress:4750', 'ftp://egress', 'not a url']) expect(() => egressLaunchEnv({ HOIKE_EGRESS_PROXY: bad })).toThrow(/HOIKE_EGRESS_PROXY/);
  });
});

describe('AgentBrowserCli with HOIKE_EGRESS_PROXY', () => {
  it('passes the proxy settings on every command, over whatever the pod set', async () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const exec: ExecFn = async (_bin, _args, opts) => {
      seen.push(opts?.env ?? {});
      return { stdout: JSON.stringify({ success: true, data: {} }), exitCode: 0 };
    };
    const cli = new AgentBrowserCli({
      session: 's', exec,
      env: { PATH: '/bin', HOIKE_EGRESS_PROXY: 'http://egress:4750', AGENT_BROWSER_PROXY: 'http://elsewhere', AGENT_BROWSER_PROXY_BYPASS: '*', AGENT_BROWSER_ARGS: '--no-sandbox', NO_PROXY: '*' },
    });
    await cli.run(['open', 'https://staging.acme.test/']);
    await cli.run(['snapshot']);
    expect(seen).toHaveLength(2);
    for (const env of seen) {
      expect(env['AGENT_BROWSER_PROXY']).toBe('http://egress:4750');
      expect(env['AGENT_BROWSER_PROXY_BYPASS']).toBe('<-loopback>');
      expect(env['AGENT_BROWSER_ARGS']).toBe('--disable-features=Translate,IsolateSandboxedIframes\n--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    }
  });

  it('changes nothing without it', async () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const exec: ExecFn = async (_bin, _args, opts) => {
      seen.push(opts?.env ?? {});
      return { stdout: JSON.stringify({ success: true, data: {} }), exitCode: 0 };
    };
    await new AgentBrowserCli({ session: 's', exec, env: { PATH: '/bin' } }).run(['snapshot']);
    expect(seen[0]).toEqual({ PATH: '/bin', AGENT_BROWSER_NO_VERSION_CHECK: '1', AGENT_BROWSER_NO_WEBMCP: '1', AGENT_BROWSER_ARGS: '--disable-features=Translate,IsolateSandboxedIframes' });
  });
});
