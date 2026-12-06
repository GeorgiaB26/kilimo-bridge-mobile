/**
 * Payee bank account routes, mounted at /api/payee-bank-accounts.
 *
 * Same approach as the banking routes: authenticate first, then requireRole on each route. No
 * route returns ciphertext or a full account number, and none can decrypt one; the decrypt helper
 * in the service is for server-side file building only.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { bankingRateLimiter } from '../middleware/security';
import {
  createPayeeBankAccount,
  listPayeeBankAccounts,
  PayeeBankAccountError,
  retirePayeeBankAccount,
  verifyPayeeBankAccount,
  type PayeeActor,
} from '../services/payeeBankAccountService';
import type { UserRole } from '../../../shared/src/roles';

const router = Router();

/** Who can add a bank account for a farmer. `agent` is the field agent role. */
export const PAYEE_ACCOUNT_CREATE_ROLES: UserRole[] = ['agent', 'admin', 'super_admin', 'platform_admin'];

/** Who can verify one. The verifier must still differ from the creator. */
export const PAYEE_ACCOUNT_VERIFY_ROLES: UserRole[] = [
  'banking_admin',
  'admin',
  'super_admin',
  'platform_admin',
];

/** Retire follows create or verify: whoever can add or approve can take an account out of use. */
export const PAYEE_ACCOUNT_RETIRE_ROLES: UserRole[] = [
  'agent',
  'banking_admin',
  'admin',
  'super_admin',
  'platform_admin',
];

/** Masked list. Banking agents can see it too, since they run payments. */
export const PAYEE_ACCOUNT_LIST_ROLES: UserRole[] = [
  'agent',
  'banking_agent',
  'banking_admin',
  'admin',
  'super_admin',
  'platform_admin',
];

function actorFrom(req: Request): PayeeActor {
  const user = req.user!;
  return {
    userId: user.userId,
    role: user.role,
    region: user.region ?? null,
    district: user.district ?? null,
    ip: req.ip,
  };
}

function handler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch((err) => {
      if (err instanceof PayeeBankAccountError) {
        res.status(err.httpStatus).json({
          error: err.message,
          code: err.code,
          ...(err.issues ? { issues: err.issues } : {}),
        });
        return;
      }
      next(err);
    });
  };
}

router.use(authenticate);
router.use(bankingRateLimiter);

/** Create a bank account for a farmer. Status starts as pending. */
router.post(
  '/',
  requireRole(...PAYEE_ACCOUNT_CREATE_ROLES),
  handler(async (req, res) => {
    const account = await createPayeeBankAccount(actorFrom(req), req.body);
    res.status(201).json({ account });
  })
);

/** Masked list for one farmer: GET /?farmer_id=...&status=... */
router.get(
  '/',
  requireRole(...PAYEE_ACCOUNT_LIST_ROLES),
  handler(async (req, res) => {
    const farmerId = typeof req.query.farmer_id === 'string' ? req.query.farmer_id : '';
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const accounts = await listPayeeBankAccounts(actorFrom(req), { farmerId, status });
    res.json({ accounts });
  })
);

/** Verify a pending account. The verifier must be a different user from the creator. */
router.post(
  '/:id/verify',
  requireRole(...PAYEE_ACCOUNT_VERIFY_ROLES),
  handler(async (req, res) => {
    const account = await verifyPayeeBankAccount(actorFrom(req), req.params.id);
    res.json({ account });
  })
);

/** Retire an account. To change one, retire it and create a new one. */
router.post(
  '/:id/retire',
  requireRole(...PAYEE_ACCOUNT_RETIRE_ROLES),
  handler(async (req, res) => {
    const account = await retirePayeeBankAccount(actorFrom(req), req.params.id);
    res.json({ account });
  })
);

export default router;
