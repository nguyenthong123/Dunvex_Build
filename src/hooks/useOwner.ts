import { useSyncExternalStore } from 'react';
import { db, doc, onSnapshot } from '../services/firebase';
import {
	onSQLiteAuthStateChanged,
	getSQLiteSessionGeneration,
	isCurrentSQLiteSession,
} from '../services/sqliteSession';
import { setApiCredentials } from '../services/apiClient';
import { licenseService } from '../services/licenseService';
import { isNativeApp } from '../utils/platform';

export interface OwnerState {
	ownerId: string;
	ownerEmail: string;
	role: string;
	isEmployee: boolean;
	accessRights?: Record<string, boolean>;
	loading: boolean;
	// Subscription fields
	isPro: boolean;
	subscriptionStatus: 'trial' | 'active' | 'expired';
	planId?: string;
	trialEndsAt?: any;
	subscriptionExpiresAt?: any;
	manualLockOrders?: boolean;
	manualLockDebts?: boolean;
	manualLockSheets?: boolean;
	manualLockAi?: boolean;
	settingsData?: any; // Raw settings for direct access
	userDisplayName?: string;
	userEmail?: string;
	systemConfig: {
		lock_free_orders: boolean;
		lock_free_debts: boolean;
		lock_free_sheets: boolean;
		maintenance_mode: boolean;
	};
}

const defaultState: OwnerState = {
	ownerId: '',
	ownerEmail: '',
	role: 'admin',
	isEmployee: false,
	loading: true,
	isPro: false,
	subscriptionStatus: 'trial',
	userDisplayName: '',
	userEmail: '',
	systemConfig: {
		lock_free_orders: false,
		lock_free_debts: false,
		lock_free_sheets: false,
		maintenance_mode: false
	}
};

let currentState: OwnerState = defaultState;
const listeners = new Set<() => void>();

function emitChange() {
	listeners.forEach(fn => fn());
}

let isInitialized = false;
let unsubAuth: (() => void) | null = null;
let unsubUser: (() => void) | null = null;
let unsubConfig: (() => void) | null = null;
let unsubSettings: (() => void) | null = null;
let unsubLicense: (() => void) | null = null;

let currentSettingsOwnerId: string | null = null;
let currentUserId: string | null = null;
let currentSessionOwnerId: string | null = null;
let currentSessionGeneration: number | null = null;
let ownerSubscriptionGeneration = 0;

let currentUser: any = null;
let userData: any = null;
let settingsData: any = null;
let configData: any = null;

const parseDateSafe = (val: any): Date | null => {
	if (!val) return null;
	if (typeof val?.toDate === 'function') return val.toDate();
	if (val?.seconds) return new Date(val.seconds * 1000);
	if (val instanceof Date) return val;
	if (typeof val === 'string') {
		const d = new Date(val);
		return isNaN(d.getTime()) ? null : d;
	}
	return null;
};

function updateUserState() {
	if (!currentUser || !userData) return;

	const uid = currentUser.uid;
	const ownerId = currentUser.ownerId || userData.ownerId || uid;
	const ownerEmail = userData.ownerEmail || currentUser.email;
	const role = userData.role || 'admin';
	const accessRights = userData.accessRights;
	const userIsPro = userData.isPro || false;

	const sessionData = (() => {
		try {
			const s = localStorage.getItem('dunvex_user_session');
			return s ? JSON.parse(s) : null;
		} catch (e) { return null; }
	})();

	const userDisplayName = userData.displayName || userData.name || sessionData?.displayName || currentUser.displayName || currentUser.email?.split('@')[0] || 'Nhân viên';
	const userEmail = currentUser.email || '';

	// Info from Settings (Optional/Defaults)
	let isPro = userIsPro;
	let subscriptionStatus: 'trial' | 'active' | 'expired' = userIsPro ? 'active' : 'trial';
	let trialEndsAt = null;
	let subscriptionExpiresAt = null;
	let planId = userData.planId || null;
	let manualLockOrders = userData.manualLockOrders || false;
	let manualLockDebts = userData.manualLockDebts || false;
	let manualLockSheets = userData.manualLockSheets || false;
	let manualLockAi = userData.manualLockAi || false;

	if (settingsData) {
		subscriptionStatus = settingsData.subscriptionStatus || 'trial';
		trialEndsAt = settingsData.trialEndsAt;
		subscriptionExpiresAt = settingsData.subscriptionExpiresAt;
		planId = settingsData.planId || planId;

		const parsedExpire = parseDateSafe(subscriptionExpiresAt);
		const parsedTrial = parseDateSafe(trialEndsAt);
		const now = new Date();

		if (subscriptionStatus === 'active') {
			if (parsedExpire && parsedExpire < now) {
				isPro = false;
				subscriptionStatus = 'expired';
			} else {
				isPro = true;
			}
		} else if (subscriptionStatus === 'trial') {
			if (parsedTrial && parsedTrial < now) {
				isPro = false;
				subscriptionStatus = 'expired';
			} else if (parsedExpire && parsedExpire < now) {
				isPro = false;
				subscriptionStatus = 'expired';
			} else {
				isPro = true;
			}
		} else {
			isPro = false;
		}

		manualLockOrders = settingsData.manualLockOrders ?? manualLockOrders;
		manualLockDebts = settingsData.manualLockDebts ?? manualLockDebts;
		manualLockSheets = settingsData.manualLockSheets ?? manualLockSheets;
		manualLockAi = settingsData.manualLockAi ?? manualLockAi;
	}

	// Authoritative Offline-Proof License Certificate Enforcement (App Native only)
	if (isNativeApp()) {
		const licStatus = licenseService.getStatus();
		if (licStatus.isExpired || licStatus.isClockTampered) {
			isPro = false;
			subscriptionStatus = 'expired';
			manualLockOrders = true;
			manualLockDebts = true;
			manualLockSheets = true;
			manualLockAi = true;
		} else if (licStatus.features.lockOrders) {
			manualLockOrders = true;
		}
	}

	// Info from System Config (Must have defaults)
	const systemConfig = configData || {
		lock_free_orders: false,
		lock_free_debts: false,
		lock_free_sheets: false,
		maintenance_mode: false
	};

	// Cập nhật global API client credentials
	setApiCredentials('', ownerId);

	currentState = {
		ownerId,
		ownerEmail,
		role,
		accessRights,
		isEmployee: ownerId !== uid,
		loading: false,
		isPro,
		subscriptionStatus,
		planId,
		trialEndsAt,
		subscriptionExpiresAt,
		manualLockOrders,
		manualLockDebts,
		manualLockSheets,
		manualLockAi,
		settingsData: settingsData || null,
		userDisplayName,
		userEmail,
		systemConfig
	};
	emitChange();
}

function checkSettings() {
	if (!currentUser || !userData) return;
	const ownerId = currentUser.ownerId || userData.ownerId || currentUser.uid;
	if (!ownerId) return;

	if (currentSettingsOwnerId === ownerId && unsubSettings) {
		return;
	}

	if (unsubSettings) {
		unsubSettings();
		unsubSettings = null;
	}

	currentSettingsOwnerId = ownerId;
	const subscriptionGeneration = ownerSubscriptionGeneration;
	const isCurrent = () =>
		subscriptionGeneration === ownerSubscriptionGeneration &&
		currentSessionOwnerId === ownerId &&
		currentSessionGeneration !== null &&
		isCurrentSQLiteSession(currentSessionGeneration, undefined, String(currentUser?.uid || ''));
	const settingsRef = doc(db, 'settings', ownerId);
	unsubSettings = onSnapshot(settingsRef, (docSnap) => {
		if (!isCurrent()) return;
		settingsData = docSnap.exists() ? docSnap.data() : null;
		updateUserState();
	}, () => {
		if (!isCurrent()) return;
		updateUserState();
	});
}

function cleanupUserListeners() {
	ownerSubscriptionGeneration++;
	if (unsubUser) { unsubUser(); unsubUser = null; }
	if (unsubConfig) { unsubConfig(); unsubConfig = null; }
	if (unsubSettings) { unsubSettings(); unsubSettings = null; }
	if (unsubLicense) { unsubLicense(); unsubLicense = null; }
	currentSettingsOwnerId = null;
	currentUserId = null;
	currentSessionOwnerId = null;
	currentSessionGeneration = null;
}

function initForUser(user: any) {
	const uid = String(user.id || user.uid || '');
	const sessionUid = String(user.uid || user.id || '');
	const ownerId = String(user.ownerId || sessionUid || '');
	const sessionGeneration = getSQLiteSessionGeneration();
	if (
		currentUserId === uid &&
		currentSessionOwnerId === ownerId &&
		currentSessionGeneration === sessionGeneration &&
		currentUser
	) {
		currentUser = user;
		updateUserState();
		checkSettings();
		return;
	}

	cleanupUserListeners();
	const subscriptionGeneration = ownerSubscriptionGeneration;
	currentUser = user;
	currentUserId = uid;
	currentSessionOwnerId = ownerId;
	currentSessionGeneration = sessionGeneration;
	userData = user;
	settingsData = null;
	configData = null;
	updateUserState();

	if (!uid) return;
	const isCurrent = () =>
		subscriptionGeneration === ownerSubscriptionGeneration &&
		currentUserId === uid &&
		currentSessionOwnerId === ownerId &&
		currentSessionGeneration === sessionGeneration &&
		isCurrentSQLiteSession(sessionGeneration, undefined, sessionUid);

	// 1. Listen to User
	const userRef = doc(db, 'users', uid);
	unsubUser = onSnapshot(userRef, (docSnap) => {
		if (!isCurrent()) return;
		userData = docSnap.exists() ? docSnap.data() : user;
		checkSettings();
		updateUserState();
	}, (err) => {
		if (!isCurrent()) return;
		console.error("useOwner: User snapshot error", err);
		updateUserState();
	});

	// 2. Listen to Global Config
	const configRef = doc(db, 'system_config', 'main');
	unsubConfig = onSnapshot(configRef, (docSnap) => {
		if (!isCurrent()) return;
		configData = docSnap.exists() ? docSnap.data() : null;
		updateUserState();
	}, () => {
		if (!isCurrent()) return;
		updateUserState();
	});

	// 3. Listen to Settings directly (loại bỏ hoàn toàn setInterval)
	checkSettings();

	// 4. Listen to License (chỉ trên Native App)
	if (isNativeApp()) {
		unsubLicense = licenseService.subscribe(() => {
			updateUserState();
		});
	}
}

function ensureInitialized() {
	if (isInitialized) return;
	isInitialized = true;

	unsubAuth = onSQLiteAuthStateChanged((user) => {
		if (user) {
			initForUser(user);
		} else {
			cleanupUserListeners();
			currentUser = null;
			userData = null;
			settingsData = null;
			configData = null;
			currentState = { ...defaultState, loading: false };
			emitChange();
		}
	});

	if (typeof window !== 'undefined') {
		window.addEventListener('dunvex_profile_updated', (e: any) => {
			if (e.detail?.displayName && currentState.userDisplayName !== e.detail.displayName) {
				currentState = { ...currentState, userDisplayName: e.detail.displayName };
				emitChange();
			}
		});
	}
}

function subscribe(callback: () => void) {
	ensureInitialized();
	listeners.add(callback);
	return () => {
		listeners.delete(callback);
	};
}

function getSnapshot() {
	return currentState;
}

export function useOwner(): OwnerState {
	ensureInitialized();
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
