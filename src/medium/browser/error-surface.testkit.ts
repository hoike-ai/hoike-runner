/**
 * One page per way a real page shows an error, or shows data that only holds the word. `says`: the words `ui/no-error-surface` must report; undefined: it must pass. `title`: the page's title.
 * `fixtures/error-surface.json` holds what agent-browser 0.45.1 `snapshot --json` answered for each page (error-surface.test.ts reads it), and error-surface.integration.test.ts
 * opens the same pages in a real browser and checks that the recording still holds. A changed page has to be recorded again.
 */
export interface ErrorSurfaceCase { html: string; title?: string; says?: string }

export const ERROR_SURFACE_CASES: Readonly<Record<string, ErrorSurfaceCase>> = {
  'alert text': { html: '<main><h1>Orders</h1><div role="alert">Something went wrong</div></main>', says: 'Something went wrong' },
  'alert text in inline tags': { html: '<main><div role="alert"><p>Something <b>went</b> <em>wrong</em>.</p></div></main>', says: 'Something went wrong.' },
  'alert name': { html: '<main><div role="alert" aria-label="Something went wrong"><button>Retry</button></div></main>', says: 'Something went wrong' },
  'alert toast': { html: '<main><h1>Orders</h1></main><div role="alert"><div><div>Upload error</div><button>Close</button></div></div>', says: 'Upload error' },
  'alert in a status': { html: '<main><div role="status"><p>Import finished, 0 errors</p><div role="alert">Upload error</div></div></main>', says: 'Upload error' },
  'alert with secrets': { html: '<main><div role="alert">Error: Bearer abcdef123456 https://a.test/reset?token=abc123</div></main>', says: 'Error: Bearer [redacted]' },
  'alert beside a route announcer': { title: 'Error tracking - Acme', html: '<main><h1>Issues</h1><div role="alert">Something went wrong</div></main><div role="alert" aria-live="assertive">Error tracking - Acme</div>', says: 'Something went wrong' },
  'alert that says more than the title': { title: 'Error tracking - Acme', html: '<main><h1>Issues</h1><div role="alert"><p>Error tracking - Acme</p><p>It did not load</p></div></main>', says: 'Error tracking - Acme' },
  'log line': { html: '<main><div role="log"><p>Started</p><p>TypeError: x is undefined</p></div></main>' },
  'error-summary link': { html: '<main><div role="alert"><h2>There is a problem</h2><ul><li><a href="#e">Error: enter your email</a></li></ul></div><input id="e" aria-label="Email"></main>', says: 'Error: enter your email' },
  'field error in an alert': { html: '<main><label for="e">Email</label><input id="e" aria-invalid="true" aria-describedby="m"><p id="m" role="alert">Error: enter your email</p></main>', says: 'Error: enter your email' },
  'dialog name': { html: '<main><h1>Orders</h1></main><div role="dialog" aria-label="Something went wrong"><button>OK</button></div>', says: 'Something went wrong' },
  'modal dialog name': { html: '<main><h1>Orders</h1></main><div role="dialog" aria-modal="true" aria-label="Something went wrong"><button>OK</button></div>', says: 'Something went wrong' },
  'alertdialog text': { html: '<main><h1>Orders</h1></main><div role="alertdialog" aria-label="Oops"><p>The request is forbidden</p><button>OK</button></div>', says: 'The request is forbidden' },
  'heading': { html: '<main><h1>404 Not Found</h1></main>', says: '404 Not Found' },
  'alert in a frame': { html: '<h1>Orders</h1><iframe srcdoc="<div role=alert>Something went wrong</div>"></iframe>', says: 'Something went wrong' },

  'option (Example App)': { html: '<main><h1>Audit</h1><label for="s">Action</label><select id="s"><option>All</option><option selected>admin.finance.quickbooks.errors (10)</option></select></main>' },
  '"Error log" data table': { html: '<main><h1>Activity</h1><table aria-label="Error log"><tr><th>Error</th><th>When</th></tr><tr><td>Error loading data</td><td><a href="/1">TypeError</a></td></tr></table></main>' },
  'links and buttons': { html: '<main><h1>Tools</h1><a href="/errors">Errors</a><button>Error report</button></main>' },
  'data inside a status': { html: '<main><h1>Audit</h1><div role="status"><p>10 results</p><select aria-label="Action"><option>quickbooks.errors (10)</option></select><table><tr><th>Name</th></tr><tr><td>Error loading data</td></tr></table><button>Error report</button></div></main>' },
  // A status says progress, good news and counts of data. A page that puts a real error in one is missed.
  'toast in a status': { html: '<main><h1>Orders</h1></main><div role="status" aria-live="polite"><div><div>Upload error</div><button>Close</button></div></div>' },
  'output element': { html: '<main><output>Internal server error</output></main>' },
  'good news in a status': { html: '<main><div role="status">Import finished, 0 errors</div><div role="status">No errors found</div></main>' },
  'result count in a status': { html: '<main><div role="status">12 results for "error"</div></main>' },
  'chosen option in a status': { html: '<main><div role="status">quickbooks.errors (10) has been selected.</div></main>' },
  'list in a status': { html: '<main><div role="status"><ul><li>quickbooks.errors (10)</li></ul></div></main>' },
  'labels in a status': { html: '<main><div role="status"><label for="t">Error type</label><select id="t"><option>All</option></select><details><summary>Error details</summary><p>None</p></details></div></main>' },
  'route announcer': { title: 'Error tracking - Acme', html: '<main><h1>Issues</h1></main><div role="alert" aria-live="assertive"><p>Error  tracking - <b>Acme</b></p></div>' },
  'text after a status': { html: '<main><div role="status">Saved</div><p>How to read an error message</p></main>' },
  'audit log (Example App)': { html: '<main><h1>Audit</h1><div role="log" aria-label="Audit log"><ul><li>admin.finance.quickbooks.errors viewed</li><li><a href="/1">Sync failed: Error loading data</a></li></ul></div></main>' },
  'log inside a status': { html: '<main><div role="status"><p>Live</p><div role="log"><p>Job failed with an error</p></div></div></main>' },
  'quiet alert': { html: '<main><div role="alert">Terror and Exceptional are fine</div></main>' },
  'dialog about data': { html: '<main><h1>Orders</h1></main><div role="dialog" aria-label="Filters"><p>Show each error</p><button>OK</button></div>' },
  // The tree does not say that a field is invalid (0.45.1), so its message is a paragraph like any other. With role=alert it is read, see above.
  'invalid field, message with no role': { html: '<main><label for="e">Email</label><input id="e" aria-invalid="true" aria-describedby="m"><p id="m">Error: enter your email</p></main>' },
};
