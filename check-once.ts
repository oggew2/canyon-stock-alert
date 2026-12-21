import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isSizeAvailable } from './availability';

interface StockState {
    availability: Record<string, boolean>;
    checksSinceHeartbeat: number;
    lastSuccessfulCheck: string | null;
}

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

    const response = await fetch(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: message }),
            signal: AbortSignal.timeout(20_000),
        }
    );

    const result = await response.json() as {
        ok?: boolean;
        description?: string;
    };

    if (!response.ok || !result.ok) {
        throw new Error(`Telegram API error: ${result.description ?? response.statusText}`);
    }
}

function taiwanTime(): string {
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Taipei',
        dateStyle: 'short',
        timeStyle: 'medium',
    }).format(new Date());
}

async function readState(file: string): Promise<StockState> {
    try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'));

        // Migrate the previous availability-only state file.
        if (parsed && typeof parsed.availability === 'object') {
            return {
                availability: parsed.availability ?? {},
                checksSinceHeartbeat: parsed.checksSinceHeartbeat ?? 0,
                lastSuccessfulCheck: parsed.lastSuccessfulCheck ?? null,
            };
        }

        return {
            availability: parsed ?? {},
            checksSinceHeartbeat: 0,
            lastSuccessfulCheck: null,
        };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return {
                availability: {},
                checksSinceHeartbeat: 0,
                lastSuccessfulCheck: null,
            };
        }
        throw error;
    }
}

async function main(): Promise<void> {
    const stateFile = path.resolve(process.cwd(), '.github', 'stock-state.json');
    const state = await readState(stateFile);

    // Daily heartbeat: report the number of successful checks since
    // the previous heartbeat, then reset the counter.
    if (process.env.HEARTBEAT_ONLY === 'true') {
        const lastCheck = state.lastSuccessfulCheck ?? 'No successful check recorded';

        const recentCheck = state.lastSuccessfulCheck
            ? Date.now() - new Date(state.lastSuccessfulCheck).getTime() < 20 * 60 * 1000
            : false;

        const healthy = recentCheck && state.checksSinceHeartbeat > 0;
        const status = healthy ? '🟢 RUNNING' : '⚠️ CHECK ATTENTION';

        const message =
            `Canyon Stock Monitor — Daily Report\n\n` +
            `Status: ${status}\n` +
            `Successful checks since last report: ${state.checksSinceHeartbeat}\n` +
            `Last successful check: ${lastCheck}\n` +
            `Bikes monitored:\n` +
            Object.entries(state.availability).map(([url, available]) => {
                const bikeName = url.includes('/4530.html')
                    ? 'Aeroad CF SLX 7 AXS'
                    : 'Aeroad CF SLX 7 Di2';

                return `${bikeName}: ${available ? '🟢 IN STOCK' : '🔴 Not available'}`;
            }).join('\n') +
            `\nSize: ${required('BIKE_SIZE')}\n\n` +
            `Report time: ${taiwanTime()} (Taiwan)`;

        await sendTelegram(message);

        state.checksSinceHeartbeat = 0;
        await fs.mkdir(path.dirname(stateFile), { recursive: true });
        await fs.writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

        console.log('Daily Telegram heartbeat sent.');
        return;
    }

    const size = required('BIKE_SIZE');
    const urlsRaw = required('BIKE_URLS');

    let urls: unknown;
    try {
        urls = JSON.parse(urlsRaw);
    } catch {
        throw new Error('BIKE_URLS must be a JSON array.');
    }

    if (
        !Array.isArray(urls) ||
        urls.length === 0 ||
        !urls.every((u) => typeof u === 'string' && /^https:\/\/www\.canyon\.com\//i.test(u))
    ) {
        throw new Error('BIKE_URLS must be a non-empty array of Canyon product URLs.');
    }

    const next = { ...state.availability };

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

        if (available === null) {
            throw new Error(`Could not find size "${size}" in Canyon's size picker for ${url}.`);
        }

        const wasAvailable = state.availability[url] === true;

        console.log(
            `Result: ${available ? 'IN STOCK' : 'not available'} ` +
            `(previous: ${wasAvailable ? 'IN STOCK' : 'not available'})`
        );

        if (available && !wasAvailable) {
    const bikeName = url.includes('/4530.html')
        ? 'Aeroad CF SLX 7 AXS'
        : 'Aeroad CF SLX 7 Di2';

    await sendTelegram(
        `🚨 CANYON STOCK ALERT!\n\n` +
        `Bike: ${bikeName}\n` +
        `Colour: Metallic Acid\n` +
        `Size: ${size}\n\n` +
        `Available now:\n${url}`
    );
            console.log(`Telegram alert sent for ${url}`);
        }

        next[url] = available;
    }

    // Only count the run after every product check has succeeded.
    state.availability = next;
    state.checksSinceHeartbeat += 1;
    state.lastSuccessfulCheck = new Date().toISOString();

    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

    console.log('Stock check completed successfully.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
