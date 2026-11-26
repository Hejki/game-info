import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { chromium } from 'playwright'

const origin = 'https://www.zatrolene-hry.cz'
const documentPath = /^\/spolecenska-hra\/[a-z0-9-]+-(\d+)\/k-stazeni\/[a-z0-9-]+-(\d+)\/?$/
const maxSize = 50 * 1024 * 1024
const profile = join(
    process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'),
    'game-info', 'zatrolene-browser',
)

function documentUrl(input) {
    const url = new URL(input)
    if (![origin, 'https://zatrolene-hry.cz'].includes(url.origin) ||
        url.username || url.password || !documentPath.test(url.pathname)) {
        throw new Error('Zadej HTTPS adresu detailu dokumentu na Zatrolených hrách.')
    }
    return new URL(`${url.pathname.replace(/\/?$/, '/')}`, origin)
}

const loginPath = /^\/(?:dialog\/login-required|prihlaseni)(?:\/|$)/
const loginError = 'Přihlášení chybí nebo vypršelo. Spusť příkaz login a zkus stažení znovu.'

async function fetchPdf(request, url, referer) {
    for (let i = 0; i < 5; i++) {
        if (url.origin !== origin || url.username || url.password) {
            throw new Error('Odkaz na soubor opouští web Zatrolených her.')
        }
        if (loginPath.test(url.pathname)) throw new Error(loginError)

        // BrowserContext.request shares the authenticated cookie jar and returns
        // the PDF bytes rather than the browser's inline PDF viewer.
        const response = await request.get(url.href, {
            headers: { referer }, maxRedirects: 0, timeout: 25_000,
        })
        try {
            const headers = response.headers()
            if ([301, 302, 303, 307, 308].includes(response.status()) && headers.location) {
                url = new URL(headers.location, url)
                continue
            }
            if (!response.ok() || Number(headers['content-length']) > maxSize) {
                throw new Error('Soubor se nepodařilo stáhnout nebo překračuje 50 MiB.')
            }
            const bytes = await response.body()
            if (bytes.length > maxSize || bytes.subarray(0, 5).toString() !== '%PDF-') {
                throw new Error('Stažený soubor není PDF nebo překračuje 50 MiB.')
            }
            return bytes
        } finally {
            await response.dispose()
        }
    }
    throw new Error('Příliš mnoho přesměrování při stažení souboru.')
}

async function main() {
    const [command, input, outputArg, ...extra] = process.argv.slice(2)
    if (extra.length || (command === 'login' && (input || outputArg)) ||
        (command === 'download' && !input) || !['login', 'download'].includes(command)) {
        throw new Error('Použití: node zatrolene.mjs login | download <URL detailu> [výstup.pdf]')
    }

    const url = command === 'download' ? documentUrl(input) : null
    const output = url ? resolve(outputArg || join(
        homedir(), 'Downloads', `zatrolene-pravidla-${documentPath.exec(url.pathname)[2]}.pdf`,
    )) : null
    if (output && !output.toLowerCase().endsWith('.pdf')) {
        throw new Error('Výstup musí mít příponu .pdf.')
    }
    if (!isAbsolute(profile)) throw new Error('XDG_DATA_HOME musí být absolutní cesta.')

    await mkdir(profile, { recursive: true, mode: 0o700 })
    const context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: command !== 'login',
    })
    context.setDefaultTimeout(15_000)
    try {
        const page = context.pages()[0] ?? await context.newPage()
        if (command === 'login') {
            await page.goto(`${origin}/prihlaseni/`, { timeout: 25_000 })
            console.log('Přihlas se v otevřeném okně a potom okno zavři. Heslo zadávej pouze na webu.')
            if (!page.isClosed()) {
                await new Promise(done => {
                    page.once('close', done)
                    context.once('close', done)
                })
            }
            return
        }

        const response = await page.goto(url.href, { timeout: 25_000 })
        const current = new URL(page.url())
        if (current.origin === origin && loginPath.test(current.pathname)) throw new Error(loginError)
        if (!response?.ok() || current.origin !== origin || current.pathname !== url.pathname) {
            throw new Error('Detail dokumentu se nepodařilo otevřít.')
        }

        const button = page.getByRole('link', { name: 'Stáhnout soubor', exact: true })
        const href = await button.getAttribute('href')
        if (!href) throw new Error('Tlačítko neobsahuje odkaz na soubor.')
        const bytes = await fetchPdf(context.request, new URL(href, current), current.href)
        await mkdir(dirname(output), { recursive: true })
        await writeFile(output, bytes, { flag: 'wx', mode: 0o600 })
        console.log(output)
    } finally {
        await context.close()
    }
}

main().catch(error => {
    if (error.code === 'EEXIST') {
        console.error('Výstup už existuje. Zvol jinou cestu.')
    } else {
        // Výpis Playwrightu může obsahovat privátní URL s dočasnými parametry.
        console.error(error.message.split('\n')[0].replace(/https?:\/\/\S+/g, '[URL]'))
    }
    process.exitCode = 1
})
