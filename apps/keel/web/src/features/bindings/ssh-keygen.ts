/**
 * Makes an SSH key pair in the browser with WebCrypto and writes it as OpenSSH does: the private
 * half as an unencrypted `openssh-key-v1` file, the public half as one `authorized_keys` line.
 * The private half goes nowhere until its credential is previewed.
 */
import type { CredentialKind } from '@/protocol/wire'

export type KeyType = 'ed25519' | 'rsa'

export interface SshKeyPair {
  type: KeyType
  /** The private key file, with its final newline. */
  privateKey: string
  /** `<type> <base64> <comment>`. */
  publicKey: string
  /** `SHA256:…`, as Git hosts and `ssh-keygen -l` show it. */
  fingerprint: string
}

const utf8 = new TextEncoder()

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

/** SSH's `string`: a length, then the bytes. */
function str(data: Uint8Array | string): Uint8Array {
  const bytes = typeof data === 'string' ? utf8.encode(data) : data
  return concat(u32(bytes.length), bytes)
}

/** SSH's `mpint` for a positive number: no leading zeros, but one if the top bit is set. */
function mpint(bytes: Uint8Array): Uint8Array {
  let start = 0
  while (start < bytes.length && bytes[start] === 0) start += 1
  const n = bytes.subarray(start)
  return str((n[0] ?? 0) & 0x80 ? concat(new Uint8Array(1), n) : n)
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

function fromBase64Url(text: string | undefined): Uint8Array {
  if (text === undefined) throw new Error('The browser left part of the key out.')
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
}

/** The public blob, and the key's own part of the private section. */
async function parts(type: KeyType): Promise<{ blob: Uint8Array<ArrayBuffer>; secret: Uint8Array }> {
  const algorithm =
    type === 'ed25519'
      ? { name: 'Ed25519' }
      : { name: 'RSASSA-PKCS1-v1_5', modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
  const pair = (await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  if (type === 'ed25519') {
    const pub = fromBase64Url(jwk.x)
    const head = concat(str('ssh-ed25519'), str(pub))
    return { blob: head, secret: concat(head, str(concat(fromBase64Url(jwk.d), pub))) }
  }
  const [n, e, d, qi, p, q] = [jwk.n, jwk.e, jwk.d, jwk.qi, jwk.p, jwk.q].map((v) => mpint(fromBase64Url(v))) as [
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
    Uint8Array,
  ]
  // The public blob has e before n; the private section has n before e.
  return { blob: concat(str('ssh-rsa'), e, n), secret: concat(str('ssh-rsa'), n, e, d, qi, p, q) }
}

/** Makes a key pair. Rejects when the browser can't make this type. */
export async function generateSshKey(type: KeyType, comment: string): Promise<SshKeyPair> {
  const note = comment.replace(/\s+/g, ' ').trim()
  const { blob, secret } = await parts(type)
  const check = crypto.getRandomValues(new Uint8Array(4))
  const section = concat(check, check, secret, str(note))
  // Padded to 8 bytes with 1, 2, 3…
  const padding = Uint8Array.from({ length: (8 - (section.length % 8)) % 8 }, (_, i) => i + 1)
  const file = concat(
    utf8.encode('openssh-key-v1\0'),
    str('none'),
    str('none'),
    str(''),
    u32(1),
    str(blob),
    str(concat(section, padding)),
  )
  const lines = base64(file).match(/.{1,70}/g) ?? []
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', blob))
  return {
    type,
    privateKey: ['-----BEGIN OPENSSH PRIVATE KEY-----', ...lines, '-----END OPENSSH PRIVATE KEY-----', ''].join('\n'),
    publicKey: `${type === 'ed25519' ? 'ssh-ed25519' : 'ssh-rsa'} ${base64(blob)}${note ? ` ${note}` : ''}`,
    fingerprint: `SHA256:${base64(digest).replace(/=+$/, '')}`,
  }
}

/** The value as sent: OpenSSH refuses a key file without a final newline, and pasting often loses it. */
export function credentialValue(kind: CredentialKind, value: string): string {
  return kind === 'git_ssh_key' && value.trim() !== '' ? `${value.trim()}\n` : value
}
