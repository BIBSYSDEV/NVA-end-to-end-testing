// Node-side helpers for cypress.config.ts tasks. Nothing here runs in the
// browser, so AWS credentials, the Cognito URI and test-user passwords never
// reach it; only the resulting tokens do.
import { randomUUID } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const redirectUri = 'https://e2e.nva.aws.unit.no';
const scope = 'email https://api.nva.unit.no/scopes/frontend openid phone profile';

export interface CognitoTokens {
  access_token: string;
  id_token: string;
  refresh_token: string;
}

/**
 * Reads a required value from config.env and fails with a hint on where it
 * should come from, instead of letting an undefined slip into a URL.
 */
export const requireEnv = (env: Record<string, string | undefined>, key: string) => {
  const value = env[key];
  if (!value) {
    throw new Error(`CYPRESS_${key} is not set. Start Cypress via run-tests.sh, or export CYPRESS_${key} first.`);
  }
  return value;
};

/**
 * Returns a function that fetches secrets from AWS Secrets Manager.
 * Lazy and memoized per secret for the whole run: runs that only use cached
 * sessions never call Secrets Manager. A failed fetch clears the memo so the
 * next login attempt retries.
 */
export const createSecretReader = (env: Record<string, string | undefined>) => {
  const secretPromises = new Map<string, Promise<string>>();
  let secretsManager: SecretsManagerClient | undefined;

  return (secretId: string) => {
    if (!secretPromises.has(secretId)) {
      secretsManager ??= new SecretsManagerClient({
        region: env.AWS_REGION ?? 'eu-west-1',
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          sessionToken: env.AWS_SESSION_TOKEN,
        },
      });
      const promise = secretsManager.send(new GetSecretValueCommand({ SecretId: secretId })).then((secretResponse) => {
        if (secretResponse.SecretString === undefined) {
          throw new Error(`Secret ${secretId} has no string value`);
        }
        return secretResponse.SecretString;
      });
      promise.catch(() => {
        secretPromises.delete(secretId);
      });
      secretPromises.set(secretId, promise);
    }
    return secretPromises.get(secretId);
  };
};

interface CognitoLogin {
  cognitoUri: string;
  clientId: string;
  userId: string;
  password: string;
}

/**
 * Posts username and password to the Cognito hosted login and returns the
 * authorization code from the 302 redirect. Fails when the login does not
 * redirect, e.g. on a wrong password or a Cognito error page.
 */
const getCode = async ({ cognitoUri, clientId, userId, password }: CognitoLogin) => {
  const query = new URLSearchParams({ client_id: clientId, response_type: 'code', scope, redirect_uri: redirectUri });
  const url = `${cognitoUri}/login?${query}`;
  const csrfToken = randomUUID();

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Cookie': `XSRF-TOKEN=${csrfToken}`,
      'Origin': cognitoUri,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': url,
    },
    body: new URLSearchParams({ _csrf: csrfToken, username: userId, password }),
    redirect: 'manual',
  });

  const location = response.status === 302 ? response.headers.get('location') : null;
  const code = location && new URL(location).searchParams.get('code');
  if (!code) {
    throw new Error(`Cognito login did not redirect with an authorization code (status ${response.status})`);
  }
  return code;
};

/** Exchanges an OAuth authorization code for Cognito tokens. */
const exchangeCodeForTokens = async (cognitoUri: string, clientId: string, code: string) => {
  const response = await fetch(`${cognitoUri}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code,
    }),
    redirect: 'manual',
  });
  if (!response.ok) {
    throw new Error(`Cognito token exchange failed (status ${response.status})`);
  }
  const { access_token, id_token, refresh_token } = (await response.json()) as CognitoTokens;
  return { access_token, id_token, refresh_token };
};

/** Runs the Cognito authorization code flow for a password user and returns the tokens. */
export const fetchCognitoTokens = async (login: CognitoLogin): Promise<CognitoTokens> => {
  const code = await getCode(login);
  return exchangeCodeForTokens(login.cognitoUri, login.clientId, code);
};
