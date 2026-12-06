# Signature test files

For `tests/test_signature.py`: a file signed with a key that is not AdGuard's, to
check that the real gpgv with `keys/adguard.gpg` refuses it as `sig_unknown_key`.

| File | What |
|---|---|
| `other-key.bin` | a short text file, not the CLI |
| `other-key.bin.sig` | its detached signature by the test key below |

The test key was made once for this and its secret key thrown away (2026-12-06):

- User ID: `Decky AdGuard VPN test key (not AdGuard) <test@example.invalid>`
- Ed25519, fingerprint `4071ED8BEE32ACBB79B93971978CD17C29A05CF0`
- Made with `gpg --quick-gen-key ... ed25519 sign never` in a temporary
  `GNUPGHOME`, signed with `gpg --detach-sign`, and the folder deleted.

What gpgv prints for it with the AdGuard keyring (exit code 2):

```
[GNUPG:] ERRSIG 978CD17C29A05CF0 22 10 00 1796506094 9 4071ED8BEE32ACBB79B93971978CD17C29A05CF0
[GNUPG:] NO_PUBKEY 978CD17C29A05CF0
```
