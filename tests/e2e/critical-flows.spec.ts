import { test, expect, type Page } from './auth-fixture';
import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as XLSX from '@redoper1/xlsx-js-style';

type Role = 'student' | 'parent' | 'admin';

function isExpectedUnauthenticatedAuthResponse(response: { status: () => number; url: () => string; request: () => { method: () => string } }) {
  return response.status() === 401 && response.request().method() === 'GET' && /\/auth\/v1\/user(?:$|\?)/.test(response.url());
}

async function monitor(page: Page) {
  const errors: string[] = [];
  const responses: string[] = [];

  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', async (r) => {
    const status = r.status();
    const url = r.url();

    // Product images are optional. A stale/invalid Supabase Storage object can return
    // 409 while the UI intentionally falls back to the food icon. It is not an app/API failure.
    if (status === 409 && /\/storage\/v1\/object\//.test(url)) return;

    if (status < 400 || isExpectedUnauthenticatedAuthResponse(r)) return;
    if (!/\/rest\/|\/auth\/|\/functions\//.test(url)) return;
    let body = '';
    try { body = (await r.text()).slice(0, 300); } catch { body = '<unreadable>'; }

    // Invalid and expired student codes are deliberately rejected with HTTP 400
    // by the registration RPCs. Those are expected security outcomes in this
    // scenario, not application failures; unexpected 400s remain visible.
    const expectedParentCodeRejection =
      status === 400 &&
      /\/rest\/v1\/rpc\/(complete_parent_registration|link_parent_to_student)(?:\?|$)/.test(url) &&
      /invalid_or_expired_student_code/i.test(body);
    if (expectedParentCodeRejection) return;

    responses.push(`${status} ${r.request().method()} ${url} ${body}`);
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // Supabase intentionally returns 401 for /auth/v1/user when no session exists.
    if (/failed to load resource: the server responded with a status of 401 \(\)/i.test(m.text())) return;
    // Chromium emits a generic console error for expected rejected RPC responses.
    // The response handler above inspects API bodies and retains every unexpected 4xx/5xx.
    if (/failed to load resource: the server responded with a status of 409 \(\)/i.test(m.text())) return;
    if (/failed to load resource: the server responded with a status of 400 \(bad request\)/i.test(m.text())) return;
    errors.push(m.text());
  });
  return { errors, responses };
}

async function login(page: Page, role: Role, e2eAuth: { install: (page: Page, role: Role) => Promise<void> }) {
  await e2eAuth.install(page, role);
  const destination = role === 'student' ? '/menu' : role === 'parent' ? '/parent/family' : '/admin';
  await page.goto(destination);
  await page.waitForLoadState('domcontentloaded');
}

async function healthy(page: Page, state: Awaited<ReturnType<typeof monitor>>) {
  await expect(page.locator('body')).toBeVisible({ timeout: 15_000 });
  expect(state.errors, JSON.stringify(state.errors)).toEqual([]);
  expect(state.responses, JSON.stringify(state.responses)).toEqual([]);
  await expect(page.locator('body')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(/application error|chunkloaderror|uncaught|algo sali[oó] mal/i);
}

test.describe('critical functional flows @student', () => {
  // These flows share the real E2E Student/Admin accounts and include one real purchase.
  // Keep this stateful suite ordered while independent UI/read-only suites use CI workers in parallel.
  test.describe.configure({ mode: 'serial' });
  test('public authentication and recovery surfaces are usable', async ({ page }) => {
    const state = await monitor(page);
    for (const path of ['/login', '/register-student', '/register-student/form', '/register-parent', '/forgot-password']) {
      await page.goto(path);
      await healthy(page, state);
      await expect(page.locator('input,button').first()).toBeVisible();
    }
    await page.goto('/register-parent');
    await expect(page.getByRole('button', { name: /^verificar$/i })).toHaveCount(0);
    await expect(page.getByPlaceholder('QB-XXXXXXXXXXXXXXXX')).toBeVisible();
    await expect(page.getByText(/se comprobará y consumirá de forma segura/i)).toBeVisible();
  });

  test('parent registration recovers invalid and expired codes and redeems each valid code once', async ({ page }) => {
    const url = process.env.VITE_SUPABASE_URL;
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const studentEmail = process.env.PLAYWRIGHT_E2E_EMAIL;
    const studentPassword = process.env.PLAYWRIGHT_E2E_PASSWORD;
    if (!url || !anonKey || !serviceRoleKey || !studentEmail || !studentPassword) {
      throw new Error('Missing Supabase credentials for parent registration security E2E.');
    }

    const adminDb = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const studentResult = await adminDb.from('profiles').select('id').eq('email', studentEmail).maybeSingle();
    if (studentResult.error) throw studentResult.error;
    if (!studentResult.data?.id) throw new Error('The synthetic E2E student profile was not found.');

    const studentClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const studentSession = await studentClient.auth.signInWithPassword({ email: studentEmail, password: studentPassword });
    if (studentSession.error || !studentSession.data.session) {
      throw studentSession.error ?? new Error('Could not establish the synthetic student session for code generation.');
    }
    const generatedCode = await studentClient.rpc('get_or_create_student_code', {
      p_force_new: true,
      p_student_user_id: null,
    });
    if (generatedCode.error) throw generatedCode.error;
    const validCode = String(generatedCode.data?.code ?? '');
    expect(validCode).toMatch(/^QB-[A-F0-9]{16}$/);

    const makeCode = () => `QB-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
    const expiredCode = makeCode();
    const invalidCode = makeCode();
    const expiredInsert = await adminDb.from('family_link_codes').insert({
      student_user_id: studentResult.data.id,
      code: expiredCode,
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });
    if (expiredInsert.error) throw expiredInsert.error;

    const state = await monitor(page);
    const parentEmail = `parent-redeem-${randomUUID()}@example.invalid`;
    const password = 'RitenaParentTest!2027';
    await page.goto('/register-parent');
    await page.getByPlaceholder('QB-XXXXXXXXXXXXXXXX').fill(invalidCode);
    await page.getByPlaceholder('Tu nombre completo').fill('Acudiente E2E');
    await page.getByPlaceholder('tu@correo.com').fill(parentEmail);
    await page.locator('input[type="password"]').nth(0).fill(password);
    await page.locator('input[type="password"]').nth(1).fill(password);
    await page.getByRole('button', { name: 'Crear cuenta de Padre de Familia' }).click();

    await expect(page.getByRole('alert')).toContainText(/no es válido|ya fue utilizado|expiró/i, { timeout: 20_000 });
    const noPrematureProfile = await adminDb.from('profiles').select('id').eq('email', parentEmail).maybeSingle();
    if (noPrematureProfile.error) throw noPrematureProfile.error;
    expect(noPrematureProfile.data).toBeNull();
    const authUsers = await adminDb.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (authUsers.error) throw authUsers.error;
    const pendingParentUser = authUsers.data.users.find((user) => user.email === parentEmail);
    expect(pendingParentUser).toBeDefined();
    expect(pendingParentUser?.user_metadata?.pending_student_code).toBeUndefined();

    await page.getByPlaceholder('QB-XXXXXXXXXXXXXXXX').fill(validCode);
    await page.getByRole('button', { name: 'Reintentar vinculación' }).click();
    // Stop on the actual application error instead of hiding the RPC/profile failure
    // behind a generic navigation timeout. The monitor records Supabase response bodies.
    await page.waitForFunction(
      () => window.location.pathname === '/parent/family' ||
        Boolean(document.querySelector('[role="alert"]')?.textContent?.trim()),
      undefined,
      { timeout: 30_000 },
    );
    const recoveryAlert = page.getByRole('alert');
    if (await recoveryAlert.isVisible()) {
      throw new Error([
        'Parent registration recovery failed: ' + (await recoveryAlert.innerText()),
        'Supabase/API failures: ' + JSON.stringify(state.responses),
        'Browser errors: ' + JSON.stringify(state.errors),
      ].join('\\n'));
    }
    await expect.poll(() => new URL(page.url()).pathname).toBe('/parent/family');

    const parentProfile = await adminDb.from('profiles').select('id,role').eq('email', parentEmail).single();
    if (parentProfile.error) throw parentProfile.error;
    expect(parentProfile.data.role).toBe('parent');

    const link = await adminDb.from('parent_student_links')
      .select('id,relationship,active')
      .eq('parent_user_id', parentProfile.data.id)
      .eq('student_user_id', studentResult.data.id)
      .single();
    if (link.error) throw link.error;
    expect(link.data.active).toBe(true);
    expect(link.data.relationship).toBe('Padre');

    const redeemed = await adminDb.from('family_link_codes')
      .select('used_at,used_by_parent_user_id')
      .eq('code', validCode)
      .single();
    if (redeemed.error) throw redeemed.error;
    expect(redeemed.data.used_at).not.toBeNull();
    expect(redeemed.data.used_by_parent_user_id).toBe(parentProfile.data.id);

    const browserAuth = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const signedIn = await browserAuth.auth.signInWithPassword({ email: parentEmail, password });
    if (signedIn.error || !signedIn.data.session) {
      throw signedIn.error ?? new Error('Could not establish the synthetic parent session for replay checks.');
    }

    const replay = await browserAuth.rpc('link_parent_to_student', {
      p_student_code: validCode,
      p_relationship: 'Padre',
    });
    expect(replay.error?.message).toMatch(/invalid_or_expired_student_code/i);

    const metadataUpdate = await browserAuth.auth.updateUser({
      data: { full_name: 'Nombre que no debe persistir' },
    });
    if (metadataUpdate.error) throw metadataUpdate.error;
    const expiredRedemption = await browserAuth.rpc('complete_parent_registration', {
      p_student_code: expiredCode,
      p_relationship: 'Madre',
    });
    expect(expiredRedemption.error?.message).toMatch(/invalid_or_expired_student_code/i);

    const expiredRow = await adminDb.from('family_link_codes')
      .select('used_at,used_by_parent_user_id')
      .eq('code', expiredCode)
      .single();
    if (expiredRow.error) throw expiredRow.error;
    expect(expiredRow.data.used_at).toBeNull();
    expect(expiredRow.data.used_by_parent_user_id).toBeNull();

    const profileAfterFailedRedemption = await adminDb.from('profiles')
      .select('full_name')
      .eq('id', parentProfile.data.id)
      .single();
    if (profileAfterFailedRedemption.error) throw profileAfterFailedRedemption.error;
    expect(profileAfterFailedRedemption.data.full_name).toBe('Acudiente E2E');

    // Two different parents race to claim the last available family slot using
    // distinct valid codes. The student-row lock must serialize the limit check.
    const concurrentParentEmails = [
      `parent-race-a-${randomUUID()}@example.invalid`,
      `parent-race-b-${randomUUID()}@example.invalid`,
    ];
    const concurrentParents = await Promise.all(concurrentParentEmails.map((email) =>
      adminDb.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: 'Acudiente concurrente', role: 'parent' },
      }),
    ));
    for (const result of concurrentParents) {
      if (result.error) throw result.error;
    }

    const concurrentCodes = [makeCode(), makeCode()];
    const concurrentCodeInsert = await adminDb.from('family_link_codes').insert(
      concurrentCodes.map((code) => ({
        student_user_id: studentResult.data.id,
        code,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })),
    );
    if (concurrentCodeInsert.error) throw concurrentCodeInsert.error;

    const concurrentClients = await Promise.all(concurrentParents.map(async (result) => {
      const client = createClient(url, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const signIn = await client.auth.signInWithPassword({
        email: result.data.user.email!,
        password,
      });
      if (signIn.error || !signIn.data.session) {
        throw signIn.error ?? new Error('Could not establish a concurrent parent session.');
      }
      return client;
    }));
    const concurrentRedemptions = await Promise.all(concurrentClients.map((client, index) =>
      client.rpc('complete_parent_registration', {
        p_student_code: concurrentCodes[index],
        p_relationship: 'Acudiente',
      }),
    ));
    const successfulRedemptions = concurrentRedemptions.filter((result) => !result.error);
    const rejectedRedemptions = concurrentRedemptions.filter((result) => result.error);
    expect(successfulRedemptions).toHaveLength(1);
    expect(rejectedRedemptions).toHaveLength(1);
    expect(rejectedRedemptions[0].error?.message).toMatch(/student_parent_limit_reached/i);

    const activeFamilyLinks = await adminDb.from('parent_student_links')
      .select('parent_user_id')
      .eq('student_user_id', studentResult.data.id)
      .eq('active', true);
    if (activeFamilyLinks.error) throw activeFamilyLinks.error;
    expect(activeFamilyLinks.data).toHaveLength(2);

    const concurrentCodeRows = await adminDb.from('family_link_codes')
      .select('code,used_at,used_by_parent_user_id')
      .in('code', concurrentCodes);
    if (concurrentCodeRows.error) throw concurrentCodeRows.error;
    expect(concurrentCodeRows.data.filter((row) => row.used_at !== null)).toHaveLength(1);
    expect(concurrentCodeRows.data.filter((row) => row.used_at === null)).toHaveLength(1);

    const anonClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const anonymousRedemption = await anonClient.rpc('complete_parent_registration', {
      p_student_code: makeCode(),
      p_relationship: 'Padre',
    });
    expect(anonymousRedemption.error?.message).toMatch(/permission denied|not allowed/i);

    await Promise.all(concurrentClients.map((client) => client.auth.signOut()));

    // The successful redemption above authenticated this browser as the first parent.
    // Clear that test-only browser session before exercising a separate confirmed account;
    // otherwise SessionRestorer correctly redirects away from the public login form.
    await page.evaluate(() => {
      window.sessionStorage.removeItem('quickbite.user.auth');
      window.sessionStorage.removeItem('quickbite.admin.auth');
    });
    await page.goto('/login?preview_role=parent');
    await expect(page.locator('#login-email')).toBeVisible();

    const confirmedEmail = `parent-confirmed-${randomUUID()}@example.invalid`;
    const confirmedStudentEmail = `student-confirmed-${randomUUID()}@example.invalid`;
    // The first student's two parent slots are deliberately full after the
    // concurrent-redemption check below. Use a separate student for this
    // independent confirmed-account recovery scenario.
    const confirmedStudent = await adminDb.auth.admin.createUser({
      email: confirmedStudentEmail,
      password,
      email_confirm: true,
      user_metadata: { full_name: 'Estudiante confirmado E2E', role: 'student' },
    });
    if (confirmedStudent.error) throw confirmedStudent.error;
    // Admin-created Auth users do not consistently receive the application profile
    // trigger in the local E2E stack. Provision the fixture profile explicitly so
    // this scenario tests parent redemption, not trigger timing/availability.
    const confirmedStudentProfileUpsert = await adminDb.from('profiles').upsert({
      id: confirmedStudent.data.user.id,
      email: confirmedStudentEmail,
      full_name: 'Estudiante confirmado E2E',
      role: 'student',
      active: true,
    }, { onConflict: 'id' });
    if (confirmedStudentProfileUpsert.error) throw confirmedStudentProfileUpsert.error;
    const confirmedStudentProfile = await adminDb.from('profiles')
      .select('id,role,active')
      .eq('id', confirmedStudent.data.user.id)
      .single();
    if (confirmedStudentProfile.error) {
      throw new Error('Confirmed student profile was not provisioned: ' + JSON.stringify(confirmedStudentProfile.error));
    }
    expect(confirmedStudentProfile.data.role).toBe('student');
    expect(confirmedStudentProfile.data.active).toBe(true);

    const confirmedCode = `QB-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
    const legacyCodeInsert = await adminDb.from('family_link_codes').insert({
      student_user_id: confirmedStudentProfile.data.id,
      code: confirmedCode,
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    if (legacyCodeInsert.error) throw legacyCodeInsert.error;
    expect(confirmedCode).toMatch(/^QB-[A-F0-9]{8}$/);
    const confirmedUser = await adminDb.auth.admin.createUser({
      email: confirmedEmail,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: 'Acudiente confirmado E2E',
        role: 'parent',
      },
    });
    if (confirmedUser.error) throw confirmedUser.error;

    await page.goto('/login?preview_role=parent');
    await expect(page.locator('#login-email')).toBeVisible();
    await page.locator('#login-email').fill(confirmedEmail);
    await page.locator('#login-password').fill(password);
    await page.getByRole('button', { name: /^iniciar sesión$/i }).click();
    await expect(page.getByRole('region', { name: 'Completar vinculación familiar' })).toBeVisible({ timeout: 20_000 });
    await page.getByLabel('Nuevo código del estudiante').fill(invalidCode);
    await page.getByRole('button', { name: 'Reintentar vinculación' }).click();
    await expect(page.getByRole('alert')).toContainText(/no es válido|ya fue utilizado|expiró/i, { timeout: 20_000 });
    await page.getByLabel('Nuevo código del estudiante').fill(confirmedCode);
    // The recovery form defaults to Padre; explicitly choose Madre because this
    // scenario verifies that the selected relationship is persisted by the RPC.
    await page.getByLabel('Relación con el estudiante').selectOption('Madre');
    await page.getByRole('button', { name: 'Reintentar vinculación' }).click();
    await page.waitForURL((current) => current.pathname === '/parent/family', { timeout: 30_000 });

    const confirmedProfile = await adminDb.from('profiles').select('id,role').eq('email', confirmedEmail).single();
    if (confirmedProfile.error) throw confirmedProfile.error;
    expect(confirmedProfile.data.role).toBe('parent');
    const confirmedLink = await adminDb.from('parent_student_links')
      .select('id,relationship,active')
      .eq('parent_user_id', confirmedProfile.data.id)
      .eq('student_user_id', confirmedStudentProfile.data.id)
      .single();
    if (confirmedLink.error) throw confirmedLink.error;
    expect(confirmedLink.data.active).toBe(true);
    expect(confirmedLink.data.relationship).toBe('Madre');

    expect(state.errors, JSON.stringify(state.errors)).toEqual([]);
    expect(
      state.responses.every((response) => /rpc\/(complete_parent_registration|complete_pending_parent_registration|link_parent_to_student)/.test(response)),
      JSON.stringify(state.responses),
    ).toBe(true);
    await browserAuth.auth.signOut();
    await studentClient.auth.signOut();
    await page.close();
  });

  test('student menu supports search, category filtering and cart lifecycle', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await login(page, 'student', e2eAuth);
    await healthy(page, state);
    const search = page.locator('input[type="search"], input[placeholder*="Buscar" i], input[placeholder*="buscar" i]').first();
    if (await search.count()) { await search.fill('zzzz-no-match'); await expect(search).toHaveValue('zzzz-no-match'); await search.fill(''); }
    const categoryControls = page.getByRole('button').filter({ hasText: /^(Todas|Todo|Menú|Bebidas|Comidas|Snacks)$/i });
    if (await categoryControls.count()) await categoryControls.first().click();
    const addButtons = page.getByRole('button', { name: /agregar|añadir|sumar al carrito|comprar/i });
    if (await addButtons.count()) {
      await addButtons.first().click();
      const cartButton = page.getByRole('button', { name: /abrir carrito/i });
      await expect(cartButton).toBeVisible();
      await cartButton.click();
      const cartSheet = page.locator('div.fixed.inset-0.z-40').filter({ hasText: /tu pedido/i }).last();
      await expect(cartSheet).toBeVisible();
      await expect(cartSheet).toContainText(/tu pedido/i);
      await expect(cartSheet).toContainText(/método de pago/i);
      const minus = cartSheet.getByRole('button', { name: /disminuir|restar/i }).first();
      if (await minus.count()) await minus.click();
    }
    await healthy(page, state);
  });

  test('student account surfaces and logout work', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await e2eAuth.login(page, 'student');
    for (const path of ['/student/features', '/student/account', '/student/wallet', '/student/history', '/student/favorites', '/student/link-code', '/student/notifications']) { await page.goto(path); await healthy(page, state); }
    const logout = page.getByRole('button', { name: /cerrar sesi[oó]n/i }).first();
    if (await logout.count()) { await logout.click(); await page.waitForURL(/\/(?:login)?$/); }
    await healthy(page, state);
  });

  test('parent family interface exposes student-selection workflow', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await login(page, 'parent', e2eAuth);
    await healthy(page, state);
    const actionButtons = page.getByRole('button').filter({ hasText: /usar|seleccionar|ver|estudiante|entrar/i });
    if (await actionButtons.count()) await actionButtons.first().click();
    await healthy(page, state);
  });

  test('admin feature center has unique functional destinations', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await login(page, 'admin', e2eAuth);
    await page.goto('/admin/features');
    await healthy(page, state);
    const center = page.getByTestId('admin-feature-center');
    await expect(center).toBeVisible({ timeout: 30_000 });
    await expect(center.getByRole('heading', { name: 'Operación diaria' })).toBeVisible({ timeout: 30_000 });
    const links = center.locator('a.feature-center-card[href^="/admin/"]');
    await expect.poll(() => links.count(), { timeout: 30_000, message: 'admin feature center cards must render' }).toBe(15);
    const hrefs = await links.evaluateAll((nodes) => nodes.map((n) => (n as HTMLAnchorElement).getAttribute('href')).filter(Boolean) as string[]);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(hrefs.length).toBe(15);
    for (const href of hrefs) { await page.goto(href); await healthy(page, state); await expect(page).toHaveURL(new RegExp(`${href.replaceAll('/', '\\/')}$`)); }
  });

  test('admin orders supports detail/filter controls when data exists', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await login(page, 'admin', e2eAuth);
    await page.goto('/admin/orders');
    await healthy(page, state);
    const filter = page.getByRole('combobox').first();
    if (await filter.count()) { await filter.click(); const preparing = page.getByRole('option', { name: /en preparación/i }); if (await preparing.count()) await preparing.click(); }
    const detail = page.getByRole('button', { name: /ver detalles/i }).first();
    if (await detail.count()) { await detail.click(); await expect(page.getByRole('dialog')).toBeVisible(); const close = page.getByRole('button', { name: /cerrar/i }).first(); if (await close.count()) await close.click(); }
    await healthy(page, state);
  });

  test('admin system and reset pages expose operational controls without runtime errors', async ({ page, e2eAuth }) => {
    const state = await monitor(page);
    await login(page, 'admin', e2eAuth);
    for (const path of ['/admin/system', '/admin/reset', '/admin/payments', '/admin/wallet', '/admin/inventory', '/admin/menu', '/admin/verification', '/admin/users', '/admin/loyalty', '/admin/reports', '/admin/history']) { await page.goto(path); await healthy(page, state); }
  });

  test('unauthenticated users cannot enter protected student, parent and admin surfaces', async ({ page }) => {
    const state = await monitor(page);
    for (const path of ['/menu', '/student/wallet', '/student/history', '/student/features', '/parent/family', '/admin', '/admin/features', '/admin/users']) {
      await page.goto(path);
      await expect(page).not.toHaveURL(new RegExp(`${path.replaceAll('/', '\\/')}$`));
    }
    await healthy(page, state);
  });

  test('student purchases, admin confirms payment and fulfills the order, and records reconcile', async ({ browser, e2eAuth }, testInfo) => {
    const auditUrl = process.env.VITE_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const studentEmail = process.env.PLAYWRIGHT_E2E_EMAIL;
    if (!auditUrl || !serviceRoleKey || !studentEmail) {
      throw new Error('Missing read-only database evidence configuration for integral purchase acceptance.');
    }
    // This privileged client is read-only in this test. All mutations below are made through the real UI.
    const auditDb = createClient(auditUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const studentPage = await browser.newPage();
    const studentState = await monitor(studentPage);
    await login(studentPage, 'student', e2eAuth);
    await healthy(studentPage, studentState);

    const studentSyncLatencies: Record<string, number> = {};
    const adminPage = await browser.newPage();
    const adminState = await monitor(adminPage);
    await login(adminPage, 'admin', e2eAuth);
    await adminPage.goto('/admin/payments');
    await healthy(adminPage, adminState);

    const addButtons = studentPage.getByRole('button', { name: /^agregar$/i });
    await expect(addButtons.first()).toBeVisible();
    const productCard = addButtons.first().locator('xpath=ancestor::article[1]');
    const productName = (await productCard.locator('p').first().innerText()).trim();
    const { data: productBeforeData, error: productBeforeError } = await auditDb
      .from('products')
      .select('id,name,stock,price')
      .eq('name', productName)
      .eq('available', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (productBeforeError) throw productBeforeError;
    if (!productBeforeData) throw new Error('No pude obtener el producto desde la base de datos: ' + productName);
    const productBefore = productBeforeData as { id: string; name: string; stock: number; price: number };
    const stockBefore = Number(productBefore.stock);
    expect(stockBefore, productName + ' debe tener existencias antes de comprar').toBeGreaterThan(0);
    await expect(productCard).toContainText(productName);

    await addButtons.first().click();
    await studentPage.getByRole('button', { name: /abrir carrito/i }).click();
    const cartSheet = studentPage.getByRole('heading', { name: 'Tu pedido', exact: true }).locator('xpath=../..');
    await expect(cartSheet).toBeVisible();
    await expect(cartSheet).toContainText(/método de pago/i);
    await expect(cartSheet).toContainText(productName);

    const nequi = cartSheet.getByRole('button', { name: /^nequi/i });
    await expect(nequi).toBeVisible();
    await nequi.click();
    await cartSheet.getByRole('button', { name: /continuar al pago/i }).click();
    const paymentSheet = studentPage.getByRole('heading', { name: 'Confirmar pago', exact: true }).locator('xpath=../..');
    await expect(paymentSheet).toBeVisible();
    await expect(paymentSheet).toContainText(/pago|referencia|total/i);
    const orderSubmitStartedAt = Date.now();
    await paymentSheet.getByRole('button', { name: /enviar para aprobación/i }).click();

    const receiptOrder = studentPage.getByText(/^QB\d{6}[A-Z0-9]+$/).last();
    try {
      await expect(receiptOrder).toBeVisible({ timeout: 15_000 });
    } catch (error) {
      const body = (await studentPage.locator('body').innerText().catch(() => '')).slice(-2_000);
      throw new Error(
        `La compra no mostró el recibo. API: ${JSON.stringify(studentState.responses)}. ` +
        `Errores: ${JSON.stringify(studentState.errors)}. Pantalla: ${body}`,
        { cause: error },
      );
    }
    const orderNumber = (await receiptOrder.textContent())?.trim();
    expect(orderNumber).toMatch(/^QB\d{6}[A-Z0-9]+$/);
    if (!orderNumber) throw new Error('La aplicación no devolvió número de pedido.');

    const { data: studentProfile, error: studentProfileError } = await auditDb
      .from('profiles')
      .select('id,email')
      .ilike('email', studentEmail)
      .maybeSingle();
    if (studentProfileError) throw studentProfileError;
    if (!studentProfile) throw new Error('No encontré el perfil del estudiante E2E en la base de datos.');

    const { data: createdOrderData, error: createdOrderError } = await auditDb
      .from('orders')
      .select('id,user_id,total,status,payment_status,admin_hidden,created_at,order_items(id,product_id,quantity,price)')
      .eq('order_number', orderNumber)
      .maybeSingle();
    if (createdOrderError) throw createdOrderError;
    if (!createdOrderData) throw new Error('El pedido ' + orderNumber + ' no está persistido después de la compra.');
    const orderPersistenceConfirmedAt = Date.now();
    const adminArrivalCard = adminPage.getByTestId('admin-payment-' + orderNumber);
    await expect(adminArrivalCard).toBeVisible({ timeout: 5_000 });
    studentSyncLatencies.orderArrivalInAdmin = Date.now() - orderPersistenceConfirmedAt;
    studentSyncLatencies.checkoutToAdminQueue = Date.now() - orderSubmitStartedAt;
    expect(studentSyncLatencies.orderArrivalInAdmin).toBeLessThan(5_000);
    expect(studentSyncLatencies.checkoutToAdminQueue).toBeLessThan(10_000);
    const createdOrder = createdOrderData as {
      id: string;
      user_id: string;
      total: number;
      status: string;
      payment_status: string;
      admin_hidden: boolean;
      created_at: string;
      order_items: Array<{ id: string; product_id: string; quantity: number; price: number }>;
    };
    expect(createdOrder.user_id).toBe(studentProfile.id);
    expect(createdOrder.status).toBe('pending');
    expect(createdOrder.payment_status).toBe('pending');
    expect(createdOrder.admin_hidden).toBe(false);
    expect(createdOrder.order_items).toHaveLength(1);
    expect(createdOrder.order_items[0].product_id).toBe(productBefore.id);
    expect(Number(createdOrder.total)).toBe(
      createdOrder.order_items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0),
    );

    // Regression guard: even the owner of a pending order must not update
    // payment, status, total, visibility or ownership through direct PostgREST.
    // Send the currently stored values so a regression cannot alter business data.
    const studentAccessToken = await studentPage.evaluate(() => {
      const raw = window.sessionStorage.getItem('quickbite.user.auth');
      if (!raw) return null;
      try { return (JSON.parse(raw) as { access_token?: string }).access_token ?? null; } catch { return null; }
    });
    const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
    if (!studentAccessToken || !anonKey) throw new Error('Missing student JWT or public Supabase key for the direct-write security regression.');
    const directOrderMutation = await studentPage.context().request.patch(
      `${auditUrl}/rest/v1/orders?id=eq.${createdOrder.id}`,
      {
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${studentAccessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        data: {
          status: createdOrder.status,
          payment_status: createdOrder.payment_status,
          total: Number(createdOrder.total),
          user_id: createdOrder.user_id,
          admin_hidden: createdOrder.admin_hidden,
        },
      },
    );
    expect([401, 403], 'student direct writes to protected order fields must be denied').toContain(directOrderMutation.status());
    await directOrderMutation.dispose();

    const studentStatusRpc = await studentPage.context().request.post(
      `${auditUrl}/rest/v1/rpc/admin_update_order_status`,
      {
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${studentAccessToken}`,
          'Content-Type': 'application/json',
        },
        data: { p_order_id: createdOrder.id, p_status: 'preparing' },
      },
    );
    expect([400, 401, 403], 'a student must not change order status via the admin RPC').toContain(studentStatusRpc.status());
    await studentStatusRpc.dispose();
    const { data: afterUnauthorizedStatusData, error: afterUnauthorizedStatusError } = await auditDb
      .from('orders')
      .select('status')
      .eq('id', createdOrder.id)
      .maybeSingle();
    if (afterUnauthorizedStatusError) throw afterUnauthorizedStatusError;
    expect(afterUnauthorizedStatusData?.status).toBe('pending');

    const enumerationProbe = await studentPage.context().request.post(
      `${auditUrl}/rest/v1/rpc/login_email_exists`,
      {
        headers: { apikey: anonKey, Authorization: `Bearer ${studentAccessToken}`, 'Content-Type': 'application/json' },
        data: { p_email: 'security-probe@example.invalid' },
      },
    );
    expect([401, 403, 404], 'the browser must not be able to enumerate registered emails (PostgREST may hide an ungranted RPC with 404)').toContain(enumerationProbe.status());
    await enumerationProbe.dispose();

    const purchasedQuantity = createdOrder.order_items.reduce((sum, item) => sum + Number(item.quantity), 0);
    const { data: productAfterCheckoutData, error: productAfterCheckoutError } = await auditDb
      .from('products')
      .select('stock')
      .eq('id', productBefore.id)
      .single();
    if (productAfterCheckoutError) throw productAfterCheckoutError;
    const stockAfterCheckout = Number(productAfterCheckoutData.stock);
    expect(stockAfterCheckout).toBe(stockBefore - purchasedQuantity);

    const movementSince = new Date(Date.parse(createdOrder.created_at) - 5_000).toISOString();
    const { data: movementData, error: movementError } = await auditDb
      .from('inventory_movements')
      .select('id,product_id,movement_type,quantity,previous_stock,new_stock,created_at')
      .eq('product_id', productBefore.id)
      .gte('created_at', movementSince)
      .order('created_at', { ascending: false });
    if (movementError) throw movementError;
    const matchingMovement = (movementData ?? []).filter((movement) =>
      Number(movement.previous_stock) === stockBefore
      && Number(movement.new_stock) === stockAfterCheckout
      && Number(movement.quantity) === purchasedQuantity,
    );
    expect(
      matchingMovement.length,
      'Debe existir un movimiento que concilie stock ' + stockBefore + ' → ' + stockAfterCheckout + ' para ' + orderNumber,
    ).toBeGreaterThanOrEqual(1);

    await studentPage.getByRole('button', { name: /Ver historial/i }).click();
    const studentOrderCard = studentPage.locator('article').filter({ hasText: orderNumber }).first();
    await expect(studentOrderCard).toBeVisible({ timeout: 15_000 });

    const paymentCard = adminPage.getByTestId('admin-payment-' + orderNumber);
    await expect(paymentCard).toBeVisible({ timeout: 5_000 });
    const paymentSyncStartedAt = Date.now();
    await paymentCard.getByRole('button', { name: /^confirmar$/i }).click();
    try {
      await expect(paymentCard.getByText('Confirmado', { exact: true })).toBeVisible({ timeout: 15_000 });
    } catch (error) {
      const [cardText, pageText] = await Promise.all([
        paymentCard.innerText().catch(() => '<payment card unavailable>'),
        adminPage.locator('body').innerText().catch(() => '<body unavailable>'),
      ]);
      console.error('PAYMENT_CONFIRMATION_DIAGNOSTICS', JSON.stringify({
        orderNumber,
        cardText,
        apiResponses: adminState.responses,
        browserErrors: adminState.errors,
        visiblePaymentFeedback: pageText.split('\n').filter((line) => /pago|confirm|error|falló|fallo|permiso|pedido/i.test(line)).slice(-30),
      }));
      throw error;
    }
    await expect(studentOrderCard).toContainText(/Pagado/i, { timeout: 5_000 });
    studentSyncLatencies.paymentApproval = Date.now() - paymentSyncStartedAt;
    expect(studentSyncLatencies.paymentApproval).toBeLessThan(5_000);
    await studentOrderCard.locator('button').first().click();
    await expect(studentOrderCard.getByText(/Código QR para reclamar/i)).toBeVisible({ timeout: 5_000 });

    await expect.poll(async () => {
      const { data, error } = await auditDb.from('orders').select('payment_status,status').eq('id', createdOrder.id).maybeSingle();
      if (error) throw error;
      return data?.payment_status ?? null;
    }, { timeout: 15_000 }).toBe('confirmed');
    await expect.poll(async () => {
      const { data, error } = await auditDb.from('orders').select('status').eq('id', createdOrder.id).maybeSingle();
      if (error) throw error;
      return data?.status ?? null;
    }, { timeout: 15_000 }).toBe('pending');

    await adminPage.goto('/admin/orders');
    await healthy(adminPage, adminState);
    const orderCard = adminPage.getByTestId('admin-order-' + orderNumber);
    await expect(orderCard).toBeVisible({ timeout: 15_000 });

    const preparingSyncStartedAt = Date.now();
    await orderCard.getByRole('button', { name: 'En preparación', exact: true }).click();
    await expect(orderCard).toContainText(/En preparación/i);
    await expect(studentOrderCard).toContainText(/En preparación/i, { timeout: 5_000 });
    studentSyncLatencies.preparing = Date.now() - preparingSyncStartedAt;
    expect(studentSyncLatencies.preparing).toBeLessThan(5_000);
    await expect.poll(async () => {
      const { data, error } = await auditDb.from('orders').select('status').eq('id', createdOrder.id).maybeSingle();
      if (error) throw error;
      return data?.status ?? null;
    }, { timeout: 15_000 }).toBe('preparing');
    await healthy(adminPage, adminState);

    const { data: qrOrderData, error: qrOrderError } = await auditDb
      .from('orders')
      .select('pickup_code')
      .eq('id', createdOrder.id)
      .single();
    if (qrOrderError) throw qrOrderError;
    const qrCodeForScan = String(qrOrderData.pickup_code ?? orderNumber);

    await adminPage.addInitScript((scannedCode: string) => {
      class FakeBarcodeDetector {
        async detect() {
          return [{
            rawValue: `${window.location.origin}/verify-order?code=${encodeURIComponent(scannedCode)}`,
          }];
        }
      }
      Object.defineProperty(window, 'BarcodeDetector', { configurable: true, value: FakeBarcodeDetector });
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: async () => new MediaStream(),
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'play', {
        configurable: true,
        value: () => Promise.resolve(),
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
        configurable: true,
        get: () => HTMLMediaElement.HAVE_CURRENT_DATA,
      });
    }, qrCodeForScan);
    await adminPage.goto('/admin/verification');
    await healthy(adminPage, adminState);
    await adminPage.getByRole('button', { name: /Escanear QR con cámara/i }).click();
    await expect(adminPage.getByRole('heading', { name: 'Detalles del Pedido', exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(adminPage.getByText(orderNumber, { exact: true }).first()).toBeVisible();
    await expect(adminPage.getByRole('button', { name: 'Marcar como listo para recoger', exact: true })).toBeVisible();
    await expect(adminPage.getByRole('button', { name: 'Marcar como entregado', exact: true })).toHaveCount(0);

    const adminAccessToken = await adminPage.evaluate(() => {
      const raw = window.sessionStorage.getItem('quickbite.admin.auth');
      if (!raw) return null;
      try { return (JSON.parse(raw) as { access_token?: string }).access_token ?? null; } catch { return null; }
    });
    if (!adminAccessToken) throw new Error('Missing admin JWT for state-transition regression.');
    const invalidSkip = await adminPage.context().request.post(
      `${auditUrl}/rest/v1/rpc/admin_update_order_status`,
      {
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${adminAccessToken}`,
          'Content-Type': 'application/json',
        },
        data: { p_order_id: createdOrder.id, p_status: 'delivered' },
      },
    );
    expect([400, 409], 'preparing orders must not skip directly to delivered').toContain(invalidSkip.status());
    await invalidSkip.dispose();
    const { data: afterRejectedSkip, error: afterRejectedSkipError } = await auditDb
      .from('orders')
      .select('status')
      .eq('id', createdOrder.id)
      .maybeSingle();
    if (afterRejectedSkipError) throw afterRejectedSkipError;
    expect(afterRejectedSkip?.status).toBe('preparing');

    const readySyncStartedAt = Date.now();
    await adminPage.getByRole('button', { name: 'Marcar como listo para recoger', exact: true }).click();
    await expect.poll(async () => {
      const { data, error } = await auditDb.from('orders').select('status').eq('id', createdOrder.id).maybeSingle();
      if (error) throw error;
      return data?.status ?? null;
    }, { timeout: 15_000 }).toBe('ready');
    await expect(studentOrderCard).toContainText(/Listo para recoger/i, { timeout: 5_000 });
    studentSyncLatencies.ready = Date.now() - readySyncStartedAt;
    expect(studentSyncLatencies.ready).toBeLessThan(5_000);
    await expect(adminPage.getByRole('button', { name: 'Marcar como entregado', exact: true })).toBeVisible();
    await expect(adminPage.getByRole('button', { name: 'Marcar como listo para recoger', exact: true })).toHaveCount(0);
    await healthy(adminPage, adminState);

    const deliveredSyncStartedAt = Date.now();
    await adminPage.getByRole('button', { name: 'Marcar como entregado', exact: true }).click();
    await expect.poll(async () => {
      const { data, error } = await auditDb.from('orders').select('status').eq('id', createdOrder.id).maybeSingle();
      if (error) throw error;
      return data?.status ?? null;
    }, { timeout: 15_000 }).toBe('delivered');
    await expect(studentOrderCard).toContainText(/Entregado/i, { timeout: 5_000 });
    studentSyncLatencies.delivered = Date.now() - deliveredSyncStartedAt;
    expect(studentSyncLatencies.delivered).toBeLessThan(5_000);
    await expect(studentOrderCard.getByText(/Código QR para reclamar/i)).toHaveCount(0);
    await expect(studentOrderCard.getByText(/El código QR ya no está disponible/i)).toBeVisible();
    await expect(adminPage.getByRole('button', { name: /Marcar como/i })).toHaveCount(0);
    console.info('STUDENT_ORDER_SYNC_LATENCIES', JSON.stringify(studentSyncLatencies));
    await testInfo.attach('student-order-sync-latencies.json', {
      body: JSON.stringify(studentSyncLatencies, null, 2),
      contentType: 'application/json',
    });
    await healthy(adminPage, adminState);


    const openAdminMenu = adminPage.getByRole('button', { name: 'Abrir menú lateral', exact: true });
    if (await openAdminMenu.count() && await openAdminMenu.isVisible()) await openAdminMenu.click();
    const adminLogout = adminPage.getByRole('button', { name: /cerrar sesión/i }).first();
    await adminLogout.scrollIntoViewIfNeeded();
    await adminLogout.click();
    await adminPage.waitForURL((url) => url.pathname === '/login');
    await adminPage.close();

    const { data: productAfterDeliveryData, error: productAfterDeliveryError } = await auditDb
      .from('products')
      .select('stock')
      .eq('id', productBefore.id)
      .single();
    if (productAfterDeliveryError) throw productAfterDeliveryError;
    expect(Number(productAfterDeliveryData.stock)).toBe(stockAfterCheckout);

    await studentPage.goto('/student/history');
    await healthy(studentPage, studentState);
    const historyCard = studentPage.locator('article').filter({ hasText: orderNumber }).first();
    await expect(historyCard).toBeVisible({ timeout: 15_000 });
    await expect(historyCard).toContainText(/Número de pedido/i);
    const orderNumberLine = historyCard.locator('div.grid').filter({ hasText: /Número de pedido/i }).last();
    await expect(orderNumberLine).toContainText(orderNumber);
    await expect(historyCard.getByText(/entregado/i).first()).toBeVisible();
    await studentPage.close();

    const reportPage = await browser.newPage();
    const reportState = await monitor(reportPage);
    await login(reportPage, 'admin', e2eAuth);
    await reportPage.goto('/admin/reports');
    await healthy(reportPage, reportState);
    const purchaseDate = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(createdOrder.created_at));
    await reportPage.getByLabel('Fecha de referencia del informe').fill(purchaseDate);
    await reportPage.getByRole('button', { name: 'Diario', exact: true }).click();
    const downloadPromise = reportPage.waitForEvent('download');
    await reportPage.getByRole('button', { name: /descargar excel/i }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/i);
    const downloadPath = testInfo.outputPath(download.suggestedFilename());
    await download.saveAs(downloadPath);
    const workbook = XLSX.read(readFileSync(downloadPath), { type: 'buffer' });
    expect(workbook.Sheets['Ventas']).toBeDefined();
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets['Ventas'], { header: 1, raw: true }) as unknown[][];
    const exportedOrder = rows.find((row) => String(row[0] ?? '') === orderNumber);
    expect(exportedOrder, 'El Excel diario debe incluir el pedido ' + orderNumber).toBeDefined();
    if (!exportedOrder) throw new Error('El Excel diario no contiene el pedido ' + orderNumber + '.');
    expect(String(exportedOrder[6])).toBe('Entregado');
    expect(String(exportedOrder[7])).toBe('Confirmado');
    expect(Number(exportedOrder[11])).toBe(Number(createdOrder.total));
    await healthy(reportPage, reportState);
    await reportPage.close();
  });

  test('official Ritena logo assets load on login and each main role surface', async ({ browser, e2eAuth }) => {
    const assertOfficialLogoLoads = async (page: import('@playwright/test').Page) => {
      const logo = page.locator('.qb-logo img').first();
      await expect(logo).toBeVisible();
      await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
    };

    const loginPage = await browser.newPage();
    await loginPage.goto('/login');
    await assertOfficialLogoLoads(loginPage);
    await loginPage.close();

    for (const role of ['student', 'parent', 'admin'] as const) {
      const page = await browser.newPage();
      const state = await monitor(page);
      await login(page, role, e2eAuth);
      const route = role === 'student' ? '/menu' : role === 'parent' ? '/parent/family' : '/admin';
      await page.goto(route);
      await healthy(page, state);
      await assertOfficialLogoLoads(page);
      await page.close();
    }
  });

  test('theme preference remains account-specific across logout and login', async ({ browser, e2eAuth }) => {
    const studentPage = await browser.newPage();
    const studentState = await monitor(studentPage);
    await login(studentPage, 'student', e2eAuth);
    await studentPage.goto('/student/account');
    await healthy(studentPage, studentState);

    const lightTheme = studentPage.getByRole('radio', { name: /claro/i });
    await expect(lightTheme).toBeVisible();
    await lightTheme.click();
    await expect.poll(async () => studentPage.locator('html').getAttribute('data-qb-theme')).toBe('light');

    const studentMenu = await browser.newPage();
    const studentMenuState = await monitor(studentMenu);
    await login(studentMenu, 'student', e2eAuth);
    await studentMenu.goto('/menu');
    await healthy(studentMenu, studentMenuState);
    await studentMenu.getByRole('button', { name: /cerrar sesión/i }).first().click();
    await studentMenu.waitForURL(/\/login$/);
    await expect.poll(async () => studentMenu.locator('html').getAttribute('data-qb-theme')).toBe('light');
    const lightLoginBrandColor = await studentMenu.locator('.qb-auth-brand-subtitle').evaluate((element) => getComputedStyle(element).color);
    expect(lightLoginBrandColor).toBe('rgb(71, 85, 105)');
    await studentPage.close();
    await studentMenu.close();

    const parentPage = await browser.newPage();
    const parentState = await monitor(parentPage);
    await login(parentPage, 'parent', e2eAuth);
    await parentPage.goto('/parent/family');
    await healthy(parentPage, parentState);

    const darkTheme = parentPage.getByRole('radio', { name: /oscuro/i });
    await expect(darkTheme).toBeVisible();
    await darkTheme.click();
    await expect.poll(async () => parentPage.locator('html').getAttribute('data-qb-theme')).toBe('dark');

    await parentPage.getByRole('button', { name: /cerrar sesión/i }).first().click();
    await parentPage.waitForURL(/\/login$/);
    await expect.poll(async () => parentPage.locator('html').getAttribute('data-qb-theme')).toBe('dark');
    const darkLoginBrand = parentPage.locator('.qb-auth .qb-auth-brand-subtitle');
    await expect(darkLoginBrand).toHaveCount(1);
    await expect(darkLoginBrand).toBeVisible();
    const darkLoginBrandColor = await darkLoginBrand.evaluate((element) => getComputedStyle(element).color);
    expect(darkLoginBrandColor).toBe('rgb(170, 183, 201)');
    await parentPage.close();

    const studentAgain = await browser.newPage();
    const studentAgainState = await monitor(studentAgain);
    await login(studentAgain, 'student', e2eAuth);
    await expect.poll(async () => studentAgain.locator('html').getAttribute('data-qb-theme')).toBe('light');
    await healthy(studentAgain, studentAgainState);
    await studentAgain.close();
  });

  test('student and admin critical surfaces do not overflow on mobile and tablet widths', async ({ browser, e2eAuth }) => {
    for (const width of [390, 768, 1024]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      const state = await monitor(page);
      await login(page, 'student', e2eAuth);
      await page.goto('/menu');
      await healthy(page, state);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `student /menu horizontal overflow at ${width}px`).toBeLessThanOrEqual(1);
      await page.close();
    }

    const adminPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const adminState = await monitor(adminPage);
    await login(adminPage, 'admin', e2eAuth);
    await adminPage.goto('/admin/orders');
    await healthy(adminPage, adminState);
    const adminOverflow = await adminPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(adminOverflow, 'admin /admin/orders horizontal overflow at 390px').toBeLessThanOrEqual(1);
    await adminPage.close();
  });

});
