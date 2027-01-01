export type StreamingSendMode = 'live_steer' | 'steer' | 'queue' | 'wait';

export interface PulsarSettings {
	streamingSendMode: StreamingSendMode;
	waitForTools: boolean;
	protectCompaction: boolean;
	theme: 'dark' | 'light';
	steerPulseEffect: boolean;
}

const STORAGE_KEY = 'pulsar.settings.v1';

const DEFAULTS: PulsarSettings = {
	protectCompaction: true,
	steerPulseEffect: true,
	streamingSendMode: 'live_steer',
	theme: 'dark',
	waitForTools: true
};

function loadInitial(): PulsarSettings {
	if (typeof localStorage === 'undefined') return { ...DEFAULTS };
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return { ...DEFAULTS };
		return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<PulsarSettings>) };
	} catch {
		return { ...DEFAULTS };
	}
}

class SettingsStore {
	value = $state<PulsarSettings>(loadInitial());

	constructor() {
		this.applyTheme();
	}

	update(patch: Partial<PulsarSettings>): void {
		this.value = { ...this.value, ...patch };
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(this.value));
		}
		this.applyTheme();
	}

	private applyTheme(): void {
		if (typeof document === 'undefined') return;
		document.documentElement.classList.toggle('dark', this.value.theme === 'dark');
	}
}

export const settingsStore = new SettingsStore();
