import { URL } from 'node:url';
import { describe, expect, it } from 'test-anywhere';
import { compareTools, toolPins } from '../scripts/check-tool-freshness.mjs';

describe('scheduled CI tool freshness', () => {
  it('reports the exact preview and Node compatibility pins with reasons', async () => {
    const reviewed = {
      '@types/node': '26.6.12',
      'browser-commander': '0.37.2',
      playwright: '1.66.1',
    };
    const names = Object.keys(reviewed);
    const pins = toolPins().filter(([name]) => names.includes(name));
    expect(pins.length).toBe(names.length);
    const results = await compareTools(pins, (url) => ({
      ok: true,
      json: () => {
        const name = decodeURIComponent(new URL(url).pathname.split('/')[1]);
        return { name, version: reviewed[name] };
      },
    }));
    expect(results.length).toBe(pins.length);
    for (const result of results) {
      expect(result.status).toBe('constrained');
      expect(result.reason).toMatch(/Node|Playwright|browser/);
    }
  });

  it('flags unreviewed versions and invalid registry responses', async () => {
    const pins = [
      ['browser-commander', '0.8.1'],
      ['other', '1.0.0'],
    ];
    const results = await compareTools(pins, () => ({
      ok: true,
      json: () => ({ name: 'browser-commander', version: '0.38.0' }),
    }));
    expect(results.map(({ status }) => status)).toEqual([
      'drift',
      'lookup failed',
    ]);
  });
});
