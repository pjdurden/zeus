jest.mock('./Stores', () => ({
    activityStore: { getSortedActivity: jest.fn() },
    connectivityStore: {
        isOffline: false,
        start: jest.fn(),
        stop: jest.fn(),
        onReconnect: jest.fn()
    }
}));
jest.mock('./SettingsStore', () => ({ DEFAULT_NOSTR_RELAYS: [] }));
jest.mock('react-native-blob-util', () => ({}));
jest.mock('@nostr-dev-kit/ndk', () => ({
    __esModule: true,
    default: jest.fn()
}));
jest.mock('../utils/NostrUtils', () => ({}));
jest.mock('../utils/NostrMintBackup', () => ({}));
jest.mock('../utils/MigrationUtils', () => ({}));
jest.mock('../utils/ThemeUtils', () => ({}));
jest.mock('../utils/LocaleUtils', () => ({ localeString: (s: string) => s }));
jest.mock('../NavigationService', () => ({}));
jest.mock('../cashu-cdk', () => ({
    __esModule: true,
    default: {
        isAvailable: jest.fn(() => true),
        addMint: jest.fn(),
        getMintUrls: jest.fn(),
        getBalances: jest.fn(),
        getTotalBalance: jest.fn(),
        getMintBalance: jest.fn(),
        listTransactions: jest.fn(),
        createMeltQuote: jest.fn(),
        checkMeltQuote: jest.fn(),
        melt: jest.fn(),
        meltPartial: jest.fn()
    }
}));
jest.mock('../storage', () => ({
    __esModule: true,
    default: { setItem: jest.fn(), getItem: jest.fn(), removeItem: jest.fn() },
    getRawItem: jest.fn(),
    removeRawItem: jest.fn(),
    KEY_PREFIX: 'zeus:'
}));

import CashuDevKit from '../cashu-cdk';
import Storage from '../storage';
import CashuStore from './CashuStore';

const cdk = CashuDevKit as unknown as Record<string, jest.Mock>;
const storage = Storage as unknown as Record<string, jest.Mock>;

const MINT = 'https://mint.example';
const INVOICE = 'lnbc10u1paymentacrossswitch';
const PAYMENT_HASH = 'ab'.repeat(32);

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const until = async (condition: () => boolean) => {
    for (let i = 0; i < 50 && !condition(); i++) await tick();
    expect(condition()).toBe(true);
};

// Writes of a wallet's stored payment history
const historyWritesTo = (nodeDir: string) =>
    storage.setItem.mock.calls.filter(
        ([key]) => key === `${nodeDir}-cashu-payments`
    );

// The invoices in the store's payment history
const paymentBolt11s = () =>
    (store.payments || []).map((payment: any) => payment.bolt11);

// Wallet B's history as initializeWallets() loads it
const WALLET_B_PAYMENT = {
    bolt11: 'lnbc-wallet-b',
    status: 'SUCCEEDED',
    amount: 500
};

let settingsStore: any;
let store: CashuStore;

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.clearAllMocks();
    cdk.getMintBalance.mockResolvedValue(5000);
    cdk.getBalances.mockResolvedValue({});
    cdk.getTotalBalance.mockResolvedValue(0);
    cdk.listTransactions.mockResolvedValue([]);
    cdk.getMintUrls.mockResolvedValue([MINT]);

    settingsStore = {
        implementation: 'lnd',
        lndDir: 'walletA',
        settings: { ecash: { enableCashu: true, enableMultiMint: true } }
    };
    store = new CashuStore(
        settingsStore,
        {} as any,
        { channels: [] } as any,
        { checkAndTriggerRatingModal: jest.fn() } as any
    );
    store.cdkInitialized = true;
    store.mintUrls = [MINT];
    store.selectedMintUrl = MINT;
    store.cashuWallets = {
        [MINT]: { walletId: MINT, pubkey: '', errorConnecting: false }
    } as any;
    store.payments = [];
    store.pendingMelts = [];
});

// What Wallet.fetchDataCore() does when the user selects wallet B
const switchToWalletB = () => {
    settingsStore.lndDir = 'walletB';
    store.reset();
    store.payments = [WALLET_B_PAYMENT] as any;
};

const singleMintPlan = () =>
    ({
        paymentRequest: INVOICE,
        payReq: { payment_hash: PAYMENT_HASH },
        meltQuote: {
            quote: 'quote-A',
            amount: 1000,
            fee_reserve: 3,
            state: 'UNPAID',
            expiry: 0
        },
        mintUrl: MINT,
        meltQuotes: [],
        multiMint: false,
        feeEstimate: 3
    } as any);

const multiMintPlan = () =>
    ({
        paymentRequest: INVOICE,
        payReq: { payment_hash: PAYMENT_HASH },
        mintUrl: MINT,
        meltQuotes: [
            {
                mintUrl: MINT,
                meltQuote: {
                    quote: 'quote-A',
                    amount: 1000,
                    fee_reserve: 3,
                    state: 'UNPAID',
                    expiry: 0
                },
                useRegularMelt: true
            }
        ],
        multiMint: true,
        feeEstimate: 3
    } as any);

describe('CashuStore payment across a wallet switch during the melt', () => {
    it("does not add wallet A's payment to wallet B's history", async () => {
        let answerMelt: (result: any) => void = () => {};
        cdk.melt.mockImplementation(
            () => new Promise((resolve) => (answerMelt = resolve))
        );

        const paying = store.payLnInvoiceFromEcash({
            plan: singleMintPlan(),
            amount: '1000'
        });
        await until(() => cdk.melt.mock.calls.length === 1);

        switchToWalletB();
        answerMelt({
            state: 'PAID',
            preimage: 'pre-A',
            amount: 1000,
            fee_paid: 3
        });
        await paying;

        expect(historyWritesTo('walletB')).toHaveLength(0);
        expect(paymentBolt11s()).toEqual([WALLET_B_PAYMENT.bolt11]);
        // Wallet A's melt stays tracked in wallet A's storage, so
        // reconcilePendingMelts settles it when wallet A loads again
        const pendingWrites = storage.setItem.mock.calls.filter(
            ([key]) => key === 'walletA-cashu-pending-melts'
        );
        expect(pendingWrites[pendingWrites.length - 1][1]).toEqual([
            expect.objectContaining({ quote: 'quote-A' })
        ]);
    });

    it("does not overwrite wallet B's history before wallet B has loaded it", async () => {
        let answerMelt: (result: any) => void = () => {};
        cdk.melt.mockImplementation(
            () => new Promise((resolve) => (answerMelt = resolve))
        );

        const paying = store.payLnInvoiceFromEcash({
            plan: singleMintPlan(),
            amount: '1000'
        });
        await until(() => cdk.melt.mock.calls.length === 1);

        // reset() ran, wallet B's payments are not loaded yet
        settingsStore.lndDir = 'walletB';
        store.reset();
        answerMelt({
            state: 'PAID',
            preimage: 'pre-A',
            amount: 1000,
            fee_paid: 3
        });
        await paying;

        expect(historyWritesTo('walletB')).toHaveLength(0);
        expect(store.payments).toBeUndefined();
    });

    it('does not record an in-flight payment in wallet B when the melt fails after the switch', async () => {
        let failMelt: (error: Error) => void = () => {};
        cdk.melt.mockImplementation(
            () => new Promise((_, reject) => (failMelt = reject))
        );
        // The mint still has the melt pending
        cdk.checkMeltQuote.mockResolvedValue({
            id: 'quote-A',
            state: 'PENDING',
            amount: 1000,
            fee_reserve: 3,
            expiry: 0
        });

        const paying = store.payLnInvoiceFromEcash({
            plan: singleMintPlan(),
            amount: '1000'
        });
        await until(() => cdk.melt.mock.calls.length === 1);

        switchToWalletB();
        failMelt(new Error('connection lost'));
        await paying;

        expect(historyWritesTo('walletB')).toHaveLength(0);
        expect(paymentBolt11s()).toEqual([WALLET_B_PAYMENT.bolt11]);
    });

    it("does not add wallet A's parts to wallet B's history when a multimint payment completes after the switch", async () => {
        let answerMelt: (result: any) => void = () => {};
        cdk.melt.mockImplementation(
            () => new Promise((resolve) => (answerMelt = resolve))
        );

        const paying = store.payLnInvoiceFromEcash({
            plan: multiMintPlan(),
            amount: '1000'
        });
        await until(() => cdk.melt.mock.calls.length === 1);

        switchToWalletB();
        answerMelt({
            state: 'PAID',
            preimage: 'pre-A',
            amount: 1000,
            fee_paid: 3
        });
        await paying;

        expect(historyWritesTo('walletB')).toHaveLength(0);
        expect(paymentBolt11s()).toEqual([WALLET_B_PAYMENT.bolt11]);
    });
});
