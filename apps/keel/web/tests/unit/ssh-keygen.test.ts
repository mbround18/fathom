// @vitest-environment node
/** Generated SSH keys: OpenSSH's file layout, and halves that belong together. */
import { describe, expect, it } from 'vitest'

import { credentialValue, generateSshKey } from '../../src/features/bindings/ssh-keygen'

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
const text = (b: Uint8Array) => new TextDecoder().decode(b)
const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const base64url = (b: Uint8Array) => base64(b).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const big = (b: Uint8Array) => BigInt(`0x${[...b].map((n) => n.toString(16).padStart(2, '0')).join('')}`)

/** Reads SSH fields off a buffer. */
class Reader {
  private at = 0
  private readonly buf: Uint8Array
  constructor(buf: Uint8Array) {
    this.buf = buf
  }
  take(n: number): Uint8Array<ArrayBuffer> {
    this.at += n
    return new Uint8Array(this.buf.subarray(this.at - n, this.at))
  }
  u32(): number {
    return new DataView(this.take(4).buffer).getUint32(0)
  }
  str(): Uint8Array<ArrayBuffer> {
    return this.take(this.u32())
  }
  rest(): number[] {
    return [...this.buf.subarray(this.at)]
  }
}

/** The file's public blob, and a reader on its private section past the two check numbers. */
function open(file: string) {
  const lines = file.split('\n')
  expect(lines[0]).toBe('-----BEGIN OPENSSH PRIVATE KEY-----')
  expect(lines.slice(-2)).toEqual(['-----END OPENSSH PRIVATE KEY-----', ''])
  const r = new Reader(bytes(lines.slice(1, -2).join('')))
  expect(text(r.take(15))).toBe('openssh-key-v1\0')
  expect([r.str(), r.str(), r.str()].map(text)).toEqual(['none', 'none', ''])
  expect(r.u32()).toBe(1)
  const blob = r.str()
  const section = r.str()
  expect(section.length % 8).toBe(0)
  const s = new Reader(section)
  expect(s.u32()).toBe(s.u32())
  return { blob, s }
}

describe('generateSshKey', () => {
  it('writes an Ed25519 pair whose halves match', async () => {
    const key = await generateSshKey('ed25519', ' keel  deploy\nkey ')
    const [type, b64, ...comment] = key.publicKey.split(' ')
    expect(type).toBe('ssh-ed25519')
    expect(comment.join(' ')).toBe('keel deploy key')
    expect(key.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    const { blob, s } = open(key.privateKey)
    expect(base64(blob)).toBe(b64)
    expect(text(s.str())).toBe('ssh-ed25519')
    const pub = s.str()
    const secret = s.str()
    expect(secret.slice(32)).toEqual(pub)
    expect(text(s.str())).toBe('keel deploy key')
    const padding = s.rest()
    expect(padding).toEqual(padding.map((_, i) => i + 1))
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: base64url(pub), d: base64url(secret.slice(0, 32)) }
    const priv = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign'])
    const publicHalf = await crypto.subtle.importKey('raw', pub, 'Ed25519', false, ['verify'])
    const msg = new TextEncoder().encode('keel')
    expect(await crypto.subtle.verify('Ed25519', publicHalf, await crypto.subtle.sign('Ed25519', priv, msg), msg)).toBe(true)
  })

  it('writes an RSA 4096 pair whose numbers agree', { timeout: 60_000 }, async () => {
    const key = await generateSshKey('rsa', '')
    expect(key.publicKey).toMatch(/^ssh-rsa \S+$/)
    const { blob, s } = open(key.privateKey)
    expect(text(s.str())).toBe('ssh-rsa')
    const [n, e, d, qi, p, q] = Array.from({ length: 6 }, () => big(s.str())) as [bigint, bigint, bigint, bigint, bigint, bigint]
    expect(n.toString(2)).toHaveLength(4096)
    expect(p * q).toBe(n)
    expect((d * e) % (p - 1n)).toBe(1n)
    expect((d * e) % (q - 1n)).toBe(1n)
    expect((qi * q) % p).toBe(1n)
    const pub = new Reader(blob)
    expect([text(pub.str()), big(pub.str()), big(pub.str())]).toEqual(['ssh-rsa', e, n])
  })
})

describe('credentialValue', () => {
  it('gives an SSH key its final newline and leaves other kinds alone', () => {
    expect(credentialValue('git_ssh_key', '\na\nb')).toBe('a\nb\n')
    expect(credentialValue('git_ssh_key', ' ')).toBe(' ')
    expect(credentialValue('vault_password', ' p ')).toBe(' p ')
  })
})
