import type { CognitoTokens } from '../tasks/cognito';

/**
 * Fetches a secret from AWS Secrets Manager through the readSecret task in
 * cypress.config.ts, so the AWS credentials stay in the Node process.
 * Not logged, to keep the secret out of the command log.
 */
const readSecret = (secretId: string) => cy.task<string>('readSecret', secretId, { log: false });

const storageKey = (suffix: string) =>
  `CognitoIdentityServiceProvider.${Cypress.expose('COGNITO_CLIENT_ID')}.${suffix}`;

/** The localStorage key holding the Cognito access token for the given user. */
const accessTokenKey = (userId: string) => storageKey(`${userId}.accessToken`);

/**
 * Loads the app at /filter behind the dev basic auth.
 * Needed after cy.session, which always leaves the browser on a blank page,
 * and at the start of session setup, which begins on about:blank.
 */
export const visitApp = (path = '/filter') => {
  cy.env(['DEVUSER', 'DEVPASSWORD'], { log: false }).then(({ DEVUSER, DEVPASSWORD }) => {
    cy.visit(path, {
      auth: { username: DEVUSER, password: DEVPASSWORD },
      failOnStatusCode: false,
    });
  });
};

/**
 * cy.session setup: runs the Cognito OAuth flow in Node (the cognitoLogin task)
 * and stores the resulting authentication state in localStorage. Only runs on
 * session cache misses. Visits the app first so the localStorage writes land on
 * the baseUrl origin, since cy.session snapshots storage per origin.
 */
export const sessionLoginSetup = (userId: string) => {
  visitApp();
  cy.task<CognitoTokens>('cognitoLogin', userId, { log: false }).then((tokens) =>
    storeAuthenticationState(userId, tokens)
  );
};

/**
 * Completes the federated login the app itself starts: the Login button sends
 * the browser to Cognito, which forwards to Dataporten, which forwards to the
 * Feide login for the test-user realm, and the app receives the code. Each of
 * the two foreign origins needs its own cy.origin block. Dataporten lands on
 * its discovery page by itself when it remembers no account, which holds as
 * long as test isolation clears the cookies between tests. On the user's first
 * login Dataporten asks them to accept what the client may read, and remembers
 * the answer, so the consent page may or may not appear. Dataporten's response
 * to the authorisation request after the return from Feide (the one with
 * reauthentication in the query) tells which: 200 is the consent page, a
 * redirect means the consent is already stored.
 */
export const loginThroughFeide = (feideName: string) => {
  cy.intercept({
    hostname: 'auth.dataporten.no',
    pathname: '/oauth/authorization',
    query: { reauthentication: /./ },
  }).as('returnFromFeide');
  readSecret('FeideTestUserPassword').then((password) => {
    cy.origin('https://auth.dataporten.no', () => {
      cy.get('a[href*="testusers.feide.no"]').click();
    });
    cy.origin('https://idp.feide.no', { args: { feideName, password } }, ({ feideName, password }) => {
      // The login page probes for passkeys, which the browser refuses inside the test frame.
      Cypress.on('uncaught:exception', (error) => !error.message.includes('publickey-credentials-get'));
      cy.get('form[name="f"]').within(() => {
        cy.get('input[name="feidename"]').type(feideName);
        cy.get('input[name="password"]').type(password, { log: false });
        cy.get('button[type="submit"]').click();
      });
    });
  });
  // Feide checks the password and posts back to Dataporten before the request appears.
  cy.wait('@returnFromFeide', { requestTimeout: 30000 }).then(({ response }) => {
    expect(response?.statusCode, "Dataporten's answer after the return from Feide").to.be.lessThan(400);
    if (response?.statusCode === 200) {
      cy.origin('https://auth.dataporten.no', () => {
        cy.get('button[name="continue"]').click();
      });
    }
  });
};

/**
 * Writes the localStorage state the SPA reads on startup to treat the user as
 * logged in: the Amplify CognitoIdentityServiceProvider keys plus app flags.
 * Clears storage first to drop keys the app wrote during the setup visit.
 */
const storeAuthenticationState = (userId: string, tokens: CognitoTokens) => {
  cy.window().then((win) => {
    win.localStorage.clear();
    win.localStorage.setItem(accessTokenKey(userId), tokens.access_token);
    win.localStorage.setItem(storageKey(`${userId}.idToken`), tokens.id_token);
    win.localStorage.setItem(storageKey(`${userId}.refreshToken`), tokens.refresh_token);
    win.localStorage.setItem(storageKey('LastAuthUser'), userId);
    win.localStorage.setItem(
      storageKey(`${userId}.signInDetails`),
      `{"loginId":"${userId}","authFlowType":"USER_SRP_AUTH"}`
    );
    win.localStorage.setItem('i18nextLng', 'eng');
    win.localStorage.setItem('previouslyLoggedIn', 'false');
    win.localStorage.setItem('beta', 'true');
  });
};

const TOKEN_EXPIRY_BUFFER_SECONDS = 600;

/**
 * Decodes the payload of a JWT. The segments are base64url-encoded, so '-' and
 * '_' must be mapped to standard base64 before atob can handle them.
 */
export const decodeJwtPayload = (token: string) =>
  JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));

/**
 * The origin of the configured baseUrl. cy.getAllLocalStorage keys its result
 * by bare origin, while baseUrl may carry a trailing slash.
 */
const baseUrlOrigin = () => new URL(Cypress.config('baseUrl')).origin;

/**
 * cy.session validate: passes only if a cached access token exists for the user
 * and does not expire within the buffer. A throw makes cy.session run the setup
 * again instead of restoring a stale session.
 */
export const validateSession = (userId: string) => {
  cy.getAllLocalStorage().then((storage) => {
    const token = storage[baseUrlOrigin()]?.[accessTokenKey(userId)] as string | undefined;
    if (!token) {
      throw new Error(`No cached access token for ${userId}`);
    }
    const payload = decodeJwtPayload(token);
    if (payload.exp * 1000 < Date.now() + TOKEN_EXPIRY_BUFFER_SECONDS * 1000) {
      throw new Error(`Cached token for ${userId} is expiring; re-authenticating`);
    }
  });
};

/**
 * Yields the logged-in user's access token, read on demand from the localStorage
 * that cy.session restores. The token is never copied into Cypress env/expose
 * values or written to the command log.
 */
export const getAccessToken = (): Cypress.Chainable<string> =>
  cy.window({ log: false }).then((win) => {
    const userId = win.localStorage.getItem(storageKey('LastAuthUser'));
    const accessToken = userId && win.localStorage.getItem(accessTokenKey(userId));
    if (!accessToken) {
      throw new Error('No access token in localStorage. Log in first with cy.login().');
    }
    return accessToken;
  });
