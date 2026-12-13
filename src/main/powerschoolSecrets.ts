import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import type { Cookie, Session } from 'electron'
import { AppError } from './db/connection'

/**
 * What the PowerSchool window keeps between launches, encrypted with the operating system's keyring (Keychain on
 * macOS, KWallet / Secret Service on Linux) through Electron's safeStorage. Nothing is written if no real keyring is
 * available. These files sit next to the database but are not part of it, so backups never contain them.
 *
 * - Session cookies. Chromium saves cookies that have an expiry date, but not "session" cookies, and the ADFS and
 *   PowerSchool sign-in cookies are session cookies, so without this every launch starts signed out. They are saved
 *   whenever they change and put back before the window loads; PowerSchool and ADFS still decide how long a sign-in
 *   lasts.
 * - Optionally, the teacher's username and password, used only to fill CBE's ADFS sign-in page.
 */

const COOKIES_FILE = 'powerschool-session.bin'
const LOGIN_FILE = 'powerschool-login.bin'
const path = (name: string) => join(app.getPath('userData'), name)

export interface StorageStatus {
  available: boolean
  /** Why secrets can't be stored, when they can't. */
  reason: string | null
}

export async function storageStatus(): Promise<StorageStatus> {
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
    return { available: false, reason: 'No system keyring (KWallet or Secret Service) was found to encrypt it with.' }
  }
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    return { available: false, reason: 'The system keyring is not available to encrypt it with.' }
  }
  return { available: true, reason: null }
}

async function writeSecret(name: string, data: unknown): Promise<void> {
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(data))
  writeFileSync(path(name), encrypted, { mode: 0o600 })
}

async function readSecret<T>(name: string): Promise<T | null> {
  if (!existsSync(path(name))) return null
  try {
    const { result } = await safeStorage.decryptStringAsync(readFileSync(path(name)))
    return JSON.parse(result) as T
  } catch (error) {
    console.warn(`[powerschool] could not read ${name}; ignoring it`, error)
    return null
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Session cookies

type SavedCookie = Pick<Cookie, 'name' | 'value' | 'domain' | 'hostOnly' | 'path' | 'secure' | 'httpOnly' | 'sameSite'>

const cookieUrl = (c: { domain?: string; path?: string }) => `https://${(c.domain ?? '').replace(/^\./, '')}${c.path || '/'}`

/**
 * Puts saved session cookies back into the session (as session cookies again), then keeps the file up to date as
 * cookies change. Resolves once the saved cookies are in place, so the window can load afterwards.
 */
export async function keepSessionCookies(ses: Session, allowed: (url: string) => boolean): Promise<void> {
  if (!(await storageStatus()).available) return
  for (const c of (await readSecret<SavedCookie[]>(COOKIES_FILE)) ?? []) {
    const url = cookieUrl(c)
    if (!allowed(url)) continue
    await ses.cookies
      .set({ url, name: c.name, value: c.value, domain: c.hostOnly ? undefined : c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite })
      .catch((error: unknown) => console.warn('[powerschool] could not restore a cookie', error))
  }
  let timer: NodeJS.Timeout | null = null
  const save = async () => {
    const keep = (await ses.cookies.get({}))
      .filter((c) => c.session && allowed(cookieUrl(c)))
      .map((c): SavedCookie => ({ name: c.name, value: c.value, domain: c.domain, hostOnly: c.hostOnly, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite }))
    await writeSecret(COOKIES_FILE, keep)
  }
  ses.cookies.on('changed', () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void save().catch((error: unknown) => console.warn('[powerschool] could not save the session', error)), 1000)
  })
}

export function forgetSessionCookies(): void {
  rmSync(path(COOKIES_FILE), { force: true })
}

// ---------------------------------------------------------------------------------------------------------------
// Saved sign-in

export interface SavedLogin {
  username: string
  password: string
}

export const savedLogin = (): Promise<SavedLogin | null> => readSecret<SavedLogin>(LOGIN_FILE)

export async function saveLogin(login: SavedLogin): Promise<void> {
  const status = await storageStatus()
  if (!status.available) throw new AppError(`Your sign-in can’t be saved securely: ${status.reason}`)
  if (!login.username.trim() || !login.password) throw new AppError('Enter both your username and password.')
  await writeSecret(LOGIN_FILE, { username: login.username.trim(), password: login.password })
}

export function forgetLogin(): void {
  rmSync(path(LOGIN_FILE), { force: true })
}
