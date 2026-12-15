// TEST FIXTURE ONLY: a throwaway self-signed certificate and key for storage.test. It signs nothing, protects nothing, and is not shipped (tsconfig.build.json leaves it out).
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBfjCCASOgAwIBAgIUB1CmraMwCHv/ZFFeq63i6PIUqmIwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMc3RvcmFnZS50ZXN0MCAXDTI2MTIxNTEwMTcxOFoYDzIxMjYx
MTIxMTAxNzE4WjAXMRUwEwYDVQQDDAxzdG9yYWdlLnRlc3QwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAAQW9T5iNpp1bbkF6d1+49jFUMbNeJa3d6D3H0sSIwmBPvdx
+oiHZwDFCmbDuQcztR0cfuztK5A6yzdAoTsVOUgMo0swSTAdBgNVHQ4EFgQUEEij
wWqd2g95bCgi32rOA8lqqFkwDwYDVR0TAQH/BAUwAwEB/zAXBgNVHREEEDAOggxz
dG9yYWdlLnRlc3QwCgYIKoZIzj0EAwIDSQAwRgIhAIQfzKc/kxXC48KrqDENYjPi
AHH/r1r6rw488mg/dhIAAiEAwEwgj3AxwKJsDN0Q7i2ZAwDXTTd2jULCSvqEj+DQ
Szc=
-----END CERTIFICATE-----
`;
export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgdngDaUUrttktn+h4
eTknWzqkItTwTFrG8NPtwswm7UehRANCAAQW9T5iNpp1bbkF6d1+49jFUMbNeJa3
d6D3H0sSIwmBPvdx+oiHZwDFCmbDuQcztR0cfuztK5A6yzdAoTsVOUgM
-----END PRIVATE KEY-----
`;
