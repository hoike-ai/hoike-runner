# Security policy

## Reporting a vulnerability

Use GitHub's private reporting: on this repository's **Security** tab, choose **Report a vulnerability**. Please do not open a public issue for a security problem.

Include what you found, how to reproduce it, and the version (`hoike-runner` prints it on start). We aim to acknowledge a report within three working days.

## What is in scope

The runner opens web pages in a real browser, so its safety rules are the part that matters most:

- Leaving the allowed origins, or opening a refused production host.
- Reaching a private or internal address from a hosted runner (the SSRF guard and the egress proxy).
- Any write (POST, PUT, PATCH, DELETE) getting through when writes are off.
- A secret's value appearing in a log, result, event, file or picture's text data.
- A script, raw command or page getting around any of the above.

## Supported versions

Only the latest release receives fixes while the project is at 0.x.
