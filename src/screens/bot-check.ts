// Bot-check detection. A hosted sign-in page can show a challenge (a Turnstile or other captcha, an identity provider's captcha container, a "verify
// you are human" line). Hoʻike never interacts with one: it reads the page, says there is a bot check, and stops. The script below only reads.
// An invisible widget (no size, nothing to do) is not a bot check: a person has nothing to solve, so a capture of the page is still a capture.

export interface BotCheckResult {
  found: boolean;
  /** What was seen, in plain words (`element iframe[src*="challenges.cloudflare.com"]`, `text "verify you are human"`). */
  signal?: string;
}

/** The fixed script that looks for a bot check in the current page. It answers JSON text. */
export const BOT_CHECK_SCRIPT = `(function () {
  try {
    var sel = ['iframe[src*="challenges.cloudflare.com"]', 'iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[title*="captcha" i]', 'iframe[title*="challenge" i]',
      '#clerk-captcha', '[data-cl-captcha]', '.cf-turnstile', '.g-recaptcha', '.h-captcha'];
    for (var i = 0; i < sel.length; i++) {
      var list = document.querySelectorAll(sel[i]);
      for (var j = 0; j < list.length; j++) {
        var el = list[j];
        var box = el.getBoundingClientRect();
        var shown = box.width > 8 && box.height > 8 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
        if (shown) return JSON.stringify({ found: true, signal: 'element ' + sel[i] });
      }
    }
    var text = String((document.body && document.body.innerText) || '').slice(0, 30000);
    var m = /verify (?:that )?you(?:'| a)?re? (?:a )?human|are you (?:a )?(?:human|robot)|i'?m not a robot|prove (?:that )?you(?:'| a)?re? (?:a )?human|complete the security check|checking if the site connection is secure/i.exec(text);
    if (m) return JSON.stringify({ found: true, signal: 'text "' + m[0].slice(0, 80) + '"' });
    return JSON.stringify({ found: false });
  } catch (e) {
    return JSON.stringify({ found: false });
  }
})()`;

/** The script's answer (the `result` of an `eval`) as a BotCheckResult. An answer that cannot be read is "none found". */
export function parseBotCheck(result: unknown): BotCheckResult {
  if (typeof result !== 'string') return { found: false };
  try {
    const j = JSON.parse(result) as { found?: unknown; signal?: unknown };
    return j.found === true ? { found: true, signal: typeof j.signal === 'string' ? j.signal.slice(0, 120) : 'a bot check' } : { found: false };
  } catch {
    return { found: false };
  }
}
