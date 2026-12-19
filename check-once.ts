import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isSizeAvailable } from './availability';

type StockState = Record<string, boolean>;

function required(name: string): string {
    const value = process.env[name];
    if (!value || !value.trim()) {
        throw new Error(`Missing required environment variable: ${name}`);
    }
    return value.trim();
}

async function sendTelegram(message: string): Promise<void> {
    const token = required('TELEGRAM_TOKEN');
    const chatId = required('TELEGRAM_CHAT_ID');

    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message }),
        signal: AbortSignal.timeout(20_000),
    });

    const result = await response.json() as { ok?: boolean; description?: string };
    if (!response.ok || !result.ok) {
        throw new Error(`Telegram API error: ${result.description ?? response.statusText}`);
    }
}

async function readState(file: string): Promise<StockState> {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8')) as StockState;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw error;
    }
}

async function main(): Promise<void> {
    const size = required('BIKE_SIZE');
    const urlsRaw = required('BIKE_URLS');
    let urls: unknown;

    try {
        urls = JSON.parse(urlsRaw);
    } catch {
        throw new Error('BIKE_URLS must be a JSON array, e.g. ["https://www.canyon.com/..."]');
    }

    if (!Array.isArray(urls) || urls.length === 0 || !urls.every((u) => typeof u === 'string' && /^https:\/\/www\.canyon\.com\//i.test(u))) {
        throw new Error('BIKE_URLS must be a non-empty JSON array of Canyon product URLs beginning https://www.canyon.com/.');
    }

    const stateFile = path.resolve(process.cwd(), '.github', 'stock-state.json');
    const previous = await readState(stateFile);
    const next: StockState = { ...previous };

    for (const url of urls as string[]) {
        console.log(`Checking size ${size}: ${url}`);

        const response = await fetch(url, {
            headers: {
                'user-agent': 'Mozilla/5.0 (compatible; CanyonStockAlert/1.0; +https://github.com/marcelorodrigo/canyon-stock-alert)',
                'accept-language': 'en-US,en;q=0.9',
            },
            signal: AbortSignal.timeout(25_000),
        });

        if (!response.ok) {
            throw new Error(`Canyon returned HTTP ${response.status} for ${url}`);
        }

        const html = await response.text();
        const available = isSizeAvailable(html, size);

        // A missing selector may mean Canyon changed its page markup. Fail rather
        // than silently treating a broken scrape as "out of stock".
        if (available === null) {
            throw new Error(`Could not find size "${size}" in Canyon's size picker for ${url}. The page markup may have changed, or this size is not offered.`);
        }

        const wasAvailable = previous[url] === true;
        console.log(`Result: ${available ? 'IN STOCK' : 'not available'} (previous: ${wasAvailable ? 'IN STOCK' : 'not available'})`);

        if (available && !wasAvailable) {
            await sendTelegram(`🚨 Canyon stock alert!\nSize ${size} is now available:\n${url}`);
            console.log(`Telegram alert sent for ${url}`);
        }

        next[url] = available;
    }

    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    console.log('Stock check completed successfully.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
