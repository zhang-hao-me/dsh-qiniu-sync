#!/usr/bin/env python3
"""Independent AWS Signature V4 reference, used by test/drive.mjs.

Deliberately a second implementation in another language: a signature test that
reused the JavaScript signer would only prove the code agrees with itself.
Reads one JSON request description on argv and prints the signature.
"""

import hashlib
import hmac
import json
import sys
import urllib.parse


def uri_encode(text: str, keep_slash: bool) -> str:
    safe = "-._~" + ("/" if keep_slash else "")
    return urllib.parse.quote(text, safe=safe)


def main() -> None:
    spec = json.loads(sys.argv[1])
    method = spec["method"]
    parts = urllib.parse.urlsplit(spec["url"])
    host = parts.netloc
    path = parts.path or "/"
    query = parts.query

    amz_date = spec["amzDate"]
    date_stamp = amz_date[:8]
    region = spec["region"]
    service = spec.get("service", "s3")
    payload_hash = spec["payloadHash"]

    headers = {name.lower(): value.strip() for name, value in spec.get("headers", {}).items()}
    headers["host"] = host
    headers["x-amz-content-sha256"] = payload_hash
    headers["x-amz-date"] = amz_date

    names = sorted(headers)
    canonical_headers = "".join(f"{name}:{headers[name]}\n" for name in names)
    signed_headers = ";".join(names)
    canonical_query = "&".join(
        sorted(
            f"{uri_encode(name, False)}={uri_encode(value, False)}"
            for name, value in urllib.parse.parse_qsl(query, keep_blank_values=True)
        )
    )
    canonical_uri = uri_encode(urllib.parse.unquote(path), True)
    canonical_request = "\n".join(
        [method, canonical_uri, canonical_query, canonical_headers, signed_headers, payload_hash]
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_request.encode()).hexdigest()]
    )

    def sign(key: bytes, text: str) -> bytes:
        return hmac.new(key, text.encode(), hashlib.sha256).digest()

    k_date = sign(("AWS4" + spec["secretKey"]).encode(), date_stamp)
    k_region = sign(k_date, region)
    k_service = sign(k_region, service)
    k_signing = sign(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode(), hashlib.sha256).hexdigest()
    print(json.dumps({"signature": signature, "canonicalRequest": canonical_request, "scope": scope}))


if __name__ == "__main__":
    main()
