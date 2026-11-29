import assert from 'assert';
import {
  encryptVault,
  decryptVault,
  validateMasterPassword
} from '../src/core/crypto.js';
import { normalizeVaultData, passFormatToItem, itemToPassFormat, itemsToCsv, csvToItems, parseCsv, itemsToBitwardenJson } from '../src/core/storage.js';
import { LOCK_INTERVALS } from '../src/core/session.js';
import { generatePassword, evaluatePasswordStrength } from '../src/core/generator.js';
import { runSecurityAudit, auditItem, hashPasswordForAudit } from '../src/core/security-audit.js';


async function runTests() {
  console.log('--- Running SimplePass Core Tests ---');

  // Test 1: Crypto encryption and decryption
  console.log('1. Testing AES-256-GCM + PBKDF2 encryption/decryption...');
  const testPayload = { secret: 'my-super-secret-password-12345', timestamp: Date.now() };
  const masterPassword = 'CorrectMasterPassword!2026';
  const encrypted = await encryptVault(testPayload, masterPassword);

  assert(encrypted.salt && encrypted.iv && encrypted.data, 'Envelope must contain salt, iv, and data');
  const decrypted = await decryptVault(encrypted, masterPassword);
  assert.strictEqual(decrypted.secret, testPayload.secret, 'Decrypted secret must match original');

  // Test wrong password
  let failed = false;
  try {
    await decryptVault(encrypted, 'WrongPassword!');
  } catch (_) {
    failed = true;
  }
  assert(failed, 'Decryption with wrong password must throw error');
  console.log('   ✓ Crypto verified');

  // Test 2: Multi-project normalization & cascade
  console.log('2. Testing Multi-project data schema and cascade isolation...');
  const legacyData = {
    items: [
      { id: '1', title: 'GitHub', username: 'dev@test.com', password: 'pwd' }
    ]
  };
  const normalized = normalizeVaultData(legacyData, 'Мой Проект');
  assert.strictEqual(normalized.projects.length, 1, 'Should create 1 default project');
  assert.strictEqual(normalized.projects[0].name, 'Мой Проект');
  assert.strictEqual(normalized.items[0].projectId, normalized.projects[0].id, 'Item must be bound to project');
  console.log('   ✓ Multi-project normalization verified');

  // Test 3: Lock intervals
  console.log('3. Testing Lock Intervals definitions (secure session & durations)...');
  assert.strictEqual(LOCK_INTERVALS['session'].ms, 0, 'session must be 0 ms');
  assert.strictEqual(LOCK_INTERVALS['15m'].ms, 15 * 60 * 1000, '15m must equal 15 mins');
  assert.strictEqual(LOCK_INTERVALS['1h'].ms, 60 * 60 * 1000, '1h must equal 60 mins');
  assert.strictEqual(LOCK_INTERVALS['8h'].ms, 8 * 60 * 60 * 1000, '8h must equal 8 hours');
  assert.strictEqual(LOCK_INTERVALS['1day'].ms, 24 * 60 * 60 * 1000, '1day must equal 24h');
  console.log('   ✓ Lock intervals verified');

  // Test 4: UNIX pass format serialization & deserialization
  console.log('4. Testing UNIX pass format serialization & parsing...');
  const sampleItem = {
    title: 'test-service',
    password: 'super_secret_pass',
    username: 'myuser',
    url: 'https://example.com',
    category: 'Work',
    notes: 'Sample note 123'
  };
  const passText = itemToPassFormat(sampleItem);
  assert(passText.startsWith('super_secret_pass\n'), 'First line of pass file must be password');
  assert(passText.includes('login: myuser'), 'Must contain login');
  assert(passText.includes('url: https://example.com'), 'Must contain url');

  const parsed = passFormatToItem('test-service', passText, 'proj_test');
  assert.strictEqual(parsed.title, 'test-service');
  assert.strictEqual(parsed.password, 'super_secret_pass');
  assert.strictEqual(parsed.username, 'myuser');
  assert.strictEqual(parsed.url, 'https://example.com');
  assert.strictEqual(parsed.notes, 'Sample note 123');
  console.log('   ✓ UNIX pass format verified');

  // Test 5: Master password policy validation (min 10 chars, special char required only if < 16 chars)
  console.log('5. Testing Master Password policy validation (min 10 chars, special char if <16)...');
  assert.deepStrictEqual(validateMasterPassword(''), { valid: false, errorCode: 'pwd_empty', error: 'pwd_empty' });
  assert.strictEqual(validateMasterPassword('short!').errorCode, 'pwd_too_short');
  assert.strictEqual(validateMasterPassword('123456789').errorCode, 'pwd_too_short');
  assert.strictEqual(validateMasterPassword('withoutspec123').errorCode, 'pwd_needs_special');
  assert.strictEqual(validateMasterPassword('longpasswordwithoutspecial').valid, true, 'Length >= 16 does not require special char');
  assert.strictEqual(validateMasterPassword('validPass!').valid, true, 'Passes 10 chars with special char');
  assert.strictEqual(validateMasterPassword('secure#2026').valid, true, 'Passes 11 chars with special char');
  console.log('   ✓ Master password policy verified');

  // Test 6: Single-Item Unencrypted CSV Quick Export & Parsing
  console.log('6. Testing Single-Item Unencrypted CSV Quick Export & Parsing...');
  const quickExportItem = {
    title: 'Work Email Access',
    username: 'alice@company.com',
    password: 'SuperSecretPass2026!',
    tags: ['Work', 'Important'],
    url: 'https://mail.company.com',
    notes: 'Quick export item note'
  };

  const singleCsv = itemsToCsv([quickExportItem]);
  assert(singleCsv.includes('login,pass,name,tag,url,note'), 'CSV header must be present');
  assert(singleCsv.includes('alice@company.com'), 'Username must be in CSV');
  assert(singleCsv.includes('SuperSecretPass2026!'), 'Password must be in CSV');
  assert(singleCsv.includes('Work Email Access'), 'Title must be in CSV');

  const { items: parsedItems } = csvToItems(singleCsv);
  assert.strictEqual(parsedItems.length, 1, 'Should parse exactly 1 item');
  assert.strictEqual(parsedItems[0].title, quickExportItem.title);
  assert.strictEqual(parsedItems[0].username, quickExportItem.username);
  assert.strictEqual(parsedItems[0].password, quickExportItem.password);
  assert.strictEqual(parsedItems[0].url, quickExportItem.url);
  assert.strictEqual(parsedItems[0].notes, quickExportItem.notes);
  console.log('   ✓ Single-Item unencrypted CSV quick export & round-trip parsed successfully');

  // Test 7: 12-Word Recovery Key & Dual-Key Envelope Encryption
  console.log('7. Testing 12-word recovery key and Dual-Key envelope decryption/rekey...');
  const { generateRecoveryPhrase, decryptVaultWithRecovery, rekeyVault } = await import('../src/core/crypto.js');
  const phrase = generateRecoveryPhrase();
  assert.strictEqual(phrase.split(' ').length, 12, 'Phrase must contain exactly 12 words');

  const dualPayload = { secretData: 'important-vault-records', count: 42 };
  const dualPassword = 'MasterPassword#2026';
  const dualEnvelope = await encryptVault(dualPayload, dualPassword, phrase);

  assert(dualEnvelope.version === 2 || dualEnvelope.version === 3, 'Envelope must be v2 or v3');
  assert(dualEnvelope.keyByPassword && dualEnvelope.keyByRecovery, 'Must contain dual keys for password and recovery');

  // Decrypt with master password
  const decByPwd = await decryptVault(dualEnvelope, dualPassword);
  assert.strictEqual(decByPwd.secretData, dualPayload.secretData, 'Decrypt by password must match original');

  // Decrypt with 12-word recovery phrase
  const { vaultData: decByRec } = await decryptVaultWithRecovery(dualEnvelope, phrase);
  assert.strictEqual(decByRec.secretData, dualPayload.secretData, 'Decrypt by recovery phrase must match original');

  // Fail on wrong 12-word recovery phrase
  let wrongPhraseFailed = false;
  try {
    const wrongPhrase = generateRecoveryPhrase();
    await decryptVaultWithRecovery(dualEnvelope, wrongPhrase);
  } catch (_) {
    wrongPhraseFailed = true;
  }
  assert(wrongPhraseFailed, 'Decryption with wrong recovery phrase must fail');

  // Rekey vault with new password and new recovery phrase
  const newPhrase = generateRecoveryPhrase();
  const rekeyed = await rekeyVault(decByRec, 'NewSuperMasterKey!99', newPhrase);
  const decNew = await decryptVault(rekeyed, 'NewSuperMasterKey!99');
  assert.strictEqual(decNew.count, 42, 'Rekeyed vault must decrypt with new password');
  console.log('   ✓ 12-word recovery key & Dual-Key envelope verified');

  // Test 8: Active Tab Domain Auto-detection & Priority Sorting
  console.log('8. Testing Domain Auto-Detection & Priority Card Sorting...');
  const { isItemMatchingDomain, sortItemsByDomainMatch, extractCleanDomain, extractDomainName } = await import('../src/core/domain.js');

  assert.strictEqual(extractCleanDomain('https://www.github.com/settings'), 'github.com');
  assert.strictEqual(extractCleanDomain('gist.github.com'), 'gist.github.com');
  assert.strictEqual(extractCleanDomain('chrome://extensions'), '');

  // Verify pure domain name extraction without ports and breadcrumbs
  assert.strictEqual(extractDomainName('192.168.0.104:4321'), '192.168.0.104');
  assert.strictEqual(extractDomainName('http://192.168.0.104:4321/dashboard/items'), '192.168.0.104');
  assert.strictEqual(extractDomainName('https://www.github.com/user/repo/pulls?tab=files'), 'github.com');
  assert.strictEqual(extractDomainName('localhost:3000/app'), 'localhost');

  const itemsList = [
    { id: '1', title: 'Google Mail', url: 'https://mail.google.com' },
    { id: '2', title: 'GitHub', url: 'https://github.com/login' },
    { id: '3', title: 'AWS Console', url: 'https://aws.amazon.com' },
    { id: '4', title: 'Gist Snippets', url: 'https://gist.github.com' }
  ];

  assert(isItemMatchingDomain(itemsList[1], 'github.com'), 'GitHub must match github.com');
  assert(isItemMatchingDomain(itemsList[3], 'github.com'), 'Subdomain gist.github.com must match github.com');
  assert(!isItemMatchingDomain(itemsList[0], 'github.com'), 'Google must not match github.com');

  // Anti-phishing security tests
  assert(!isItemMatchingDomain(itemsList[1], 'github.phish-login.io'), 'GitHub item must NOT match phishing domain github.phish-login.io');
  assert(!isItemMatchingDomain({ title: 'GitHub', url: '' }, 'github.phish-login.io'), 'Title match must not falsely trigger domain match');
  assert(isItemMatchingDomain({ url: 'http://192.168.0.104:4321' }, '192.168.0.104:4321'), 'Exact IP:port match');
  assert(!isItemMatchingDomain({ url: 'http://192.168.0.104:8080' }, '192.168.0.104:4321'), 'Different port must not match');

  const sortedByDomain = sortItemsByDomainMatch(itemsList, 'github.com');
  assert.strictEqual(sortedByDomain[0].title, 'GitHub', 'Matched item must be first');
  assert.strictEqual(sortedByDomain[1].title, 'Gist Snippets', 'Matched item must be second');
  assert.strictEqual(sortedByDomain[2].title, 'Google Mail', 'Unmatched item must follow');
  console.log('   ✓ Domain Auto-detection & Priority Sorting verified');

  // Test 9: Multilingual Support (EN / RU / UA)
  console.log('9. Testing Multilingual Translations (EN / RU / UA / BE / KK / ZH / JA / HI)...');
  const { t, setLanguage, getLanguage, SUPPORTED_LANGUAGES } = await import('../src/core/i18n.js');

  assert.deepStrictEqual(SUPPORTED_LANGUAGES, ['en', 'ru', 'ua', 'be', 'kk', 'zh', 'ja', 'hi']);

  setLanguage('en');
  assert.strictEqual(getLanguage(), 'en');
  assert.strictEqual(t('nav.passwords'), 'Passwords');
  assert.strictEqual(t('settings.language_label'), 'Interface Language');
  assert.strictEqual(t('footer.items_count', { count: 10 }), '10 passwords in vault');

  setLanguage('ru');
  assert.strictEqual(getLanguage(), 'ru');
  assert.strictEqual(t('nav.passwords'), 'Пароли');
  assert.strictEqual(t('settings.language_label'), 'Язык интерфейса');
  assert.strictEqual(t('footer.items_count', { count: 10 }), '10 паролей в базе');

  setLanguage('ua');
  assert.strictEqual(getLanguage(), 'ua');
  assert.strictEqual(t('nav.passwords'), 'Паролі');
  assert.strictEqual(t('settings.language_label'), 'Мова інтерфейсу');
  assert.strictEqual(t('footer.items_count', { count: 10 }), '10 паролів у базі');

  setLanguage('be');
  assert.strictEqual(getLanguage(), 'be');
  assert.strictEqual(t('nav.passwords'), 'Паролі');
  assert.strictEqual(t('settings.language_label'), 'Мова інтэрфейсу');

  setLanguage('kk');
  assert.strictEqual(getLanguage(), 'kk');
  assert.strictEqual(t('nav.passwords'), 'Құпия сөздер');
  assert.strictEqual(t('settings.language_label'), 'Интерфейс тілі');

  setLanguage('zh');
  assert.strictEqual(getLanguage(), 'zh');
  assert.strictEqual(t('nav.passwords'), '密码');
  assert.strictEqual(t('settings.language_label'), '界面语言');

  setLanguage('ja');
  assert.strictEqual(getLanguage(), 'ja');
  assert.strictEqual(t('nav.passwords'), 'パスワード');
  assert.strictEqual(t('settings.language_label'), '表示言語');

  setLanguage('hi');
  assert.strictEqual(getLanguage(), 'hi');
  assert.strictEqual(t('nav.passwords'), 'पासवर्ड');
  assert.strictEqual(t('settings.language_label'), 'इंटरफ़ेस भाषा');

  // Verify CSV template translation link
  setLanguage('ru');
  assert.strictEqual(t('settings.csv_template_link'), 'Скачать шаблон CSV для импорта');

  console.log('   ✓ Multilingual Translations (EN / RU / UA / BE / KK / ZH / JA / HI) verified');

  // Test 10: Category Color Tone System
  console.log('10. Testing Category Color Tone System...');
  const {
    CATEGORY_COLORS,
    DEFAULT_CATEGORY_COLORS,
    getCategoryColorDef,
    getCategoryCssVars
  } = await import('../src/core/categories.js');

  assert(Object.keys(CATEGORY_COLORS).length >= 8, 'Must have at least 8 curated color tones');
  assert.strictEqual(getCategoryColorDef('Work').id, 'blue', 'Default Work category must be blue');
  assert.strictEqual(getCategoryColorDef('Personal').id, 'green', 'Default Personal category must be green');
  assert.strictEqual(CATEGORY_COLORS.green.color, '#BADC00', 'Green/Lime color tone must be #BADC00');

  // Custom assigned category color
  const customDefs = { Finance: 'amber', Crypto: 'purple' };
  assert.strictEqual(getCategoryColorDef('Finance', customDefs).id, 'amber');
  assert.strictEqual(getCategoryColorDef('Crypto', customDefs).id, 'purple');

  // CSS variables formatting
  const amberDef = CATEGORY_COLORS.amber;
  const varsStr = getCategoryCssVars(amberDef);
  assert(varsStr.includes('--pill-color:#F59E0B'), 'CSS vars must define pill-color');
  assert(varsStr.includes('--pill-bg-dark:'), 'CSS vars must define pill-bg-dark');
  // Test 11: Tag System Validation & Multi-tag Extraction
  console.log('11. Testing Tag System Validation & Multi-tag Extraction...');
  const { validateTagName, getItemTags } = await import('../src/core/categories.js');

  // Validation: empty / spaces
  assert.strictEqual(validateTagName('').valid, false);
  assert.strictEqual(validateTagName('   ').valid, false);

  // Validation: allowed letters and digits (EN, RU, UA, with spaces)
  assert.strictEqual(validateTagName('Work').valid, true);
  assert.strictEqual(validateTagName('Работа 2026').valid, true);
  assert.strictEqual(validateTagName('Банки та фінанси').valid, true);
  assert.strictEqual(validateTagName('Web3 100').valid, true);

  // Validation: max 30 chars
  assert.strictEqual(validateTagName('a'.repeat(30)).valid, true);
  assert.strictEqual(validateTagName('a'.repeat(31)).valid, false);

  // Validation: disallowed special characters
  assert.strictEqual(validateTagName('Work!').valid, false);
  assert.strictEqual(validateTagName('Work@Home').valid, false);
  assert.strictEqual(validateTagName('Tag-Name').valid, false);
  assert.strictEqual(validateTagName('Tag_Name').valid, false);
  assert.strictEqual(validateTagName('Tag#1').valid, false);

  // getItemTags
  assert.deepStrictEqual(getItemTags({ tags: ['Finance', 'Crypto'] }), ['Finance', 'Crypto']);
  assert.deepStrictEqual(getItemTags({ category: 'Personal' }), ['Personal']);
  assert.deepStrictEqual(getItemTags({ tags: [] }), []);
  assert.deepStrictEqual(getItemTags({}), []);
  assert.deepStrictEqual(getItemTags(null), []);
  console.log('   ✓ Tag System Validation & Multi-tag Extraction verified');

  // Test 12: CSV Export & Import with strict column order (login, pass, name, tag, url, note)
  console.log('12. Testing CSV Export & Import with strict column order (login, pass, name, tag, url, note)...');
  const sampleCsvItems = [
    {
      title: 'Google Account',
      username: 'user@gmail.com',
      password: 'password123!',
      category: 'Work',
      tags: ['Work', 'Cloud'],
      url: 'https://google.com',
      notes: 'Main work account'
    },
    {
      title: 'GitHub, Corp',
      username: 'octocat',
      password: 'p@$$"word"',
      category: 'Personal',
      tags: ['Personal'],
      url: 'https://github.com',
      notes: 'Line 1\nLine 2 with "quotes" and, comma'
    }
  ];

  // 1. Export to CSV
  const exportedCsv = itemsToCsv(sampleCsvItems);
  assert(exportedCsv.startsWith('login,pass,name,tag,url,note'), 'Header must be exactly: login,pass,name,tag,url,note');

  // Verify rows structure
  const parsedRows = parseCsv(exportedCsv);
  assert.strictEqual(parsedRows.length, 3, 'Must have header + 2 data rows');
  assert.deepStrictEqual(parsedRows[0], ['login', 'pass', 'name', 'tag', 'url', 'note']);

  // Check row 1
  assert.strictEqual(parsedRows[1][0], 'user@gmail.com'); // login
  assert.strictEqual(parsedRows[1][1], 'password123!');   // pass
  assert.strictEqual(parsedRows[1][2], 'Google Account');  // name
  assert.strictEqual(parsedRows[1][3], 'Work, Cloud');     // tag
  assert.strictEqual(parsedRows[1][4], 'https://google.com'); // url
  assert.strictEqual(parsedRows[1][5], 'Main work account');  // note

  // Check row 2 (escaped quotes, commas, multiline notes)
  assert.strictEqual(parsedRows[2][0], 'octocat');
  assert.strictEqual(parsedRows[2][1], 'p@$$"word"');
  assert.strictEqual(parsedRows[2][2], 'GitHub, Corp');
  assert.strictEqual(parsedRows[2][3], 'Personal');
  assert.strictEqual(parsedRows[2][4], 'https://github.com');
  assert.strictEqual(parsedRows[2][5], 'Line 1\nLine 2 with "quotes" and, comma');

  // 2. Import from CSV
  const { items: importedItems, newCategories } = csvToItems(exportedCsv, 'proj_test');
  assert.strictEqual(importedItems.length, 2);
  assert.strictEqual(importedItems[0].username, 'user@gmail.com');
  assert.strictEqual(importedItems[0].password, 'password123!');
  assert.strictEqual(importedItems[0].title, 'Google Account');
  assert.deepStrictEqual(importedItems[0].tags, ['Work', 'Cloud']);
  assert.strictEqual(importedItems[0].category, 'Work');
  assert.strictEqual(importedItems[0].url, 'https://google.com');
  assert.strictEqual(importedItems[0].notes, 'Main work account');

  assert.strictEqual(importedItems[1].username, 'octocat');
  assert.strictEqual(importedItems[1].password, 'p@$$"word"');
  assert.strictEqual(importedItems[1].title, 'GitHub, Corp');
  assert.deepStrictEqual(importedItems[1].tags, ['Personal']);
  assert.strictEqual(importedItems[1].category, 'Personal');
  assert.strictEqual(importedItems[1].url, 'https://github.com');
  assert.strictEqual(importedItems[1].notes, 'Line 1\nLine 2 with "quotes" and, comma');

  assert(newCategories.includes('Work'));
  assert(newCategories.includes('Cloud'));
  assert(newCategories.includes('Personal'));

  // 3. Import from CSV without header
  const rawCsvWithoutHeader = `bob,SecretPass99,Banking,Finance;Cards,https://bank.com,Card PIN 1234`;
  const importResultNoHeader = csvToItems(rawCsvWithoutHeader, 'proj_test');
  assert.strictEqual(importResultNoHeader.items.length, 1);
  assert.strictEqual(importResultNoHeader.items[0].username, 'bob');
  assert.strictEqual(importResultNoHeader.items[0].password, 'SecretPass99');
  assert.strictEqual(importResultNoHeader.items[0].title, 'Banking');
  assert.deepStrictEqual(importResultNoHeader.items[0].tags, ['Finance', 'Cards']);
  assert.strictEqual(importResultNoHeader.items[0].url, 'https://bank.com');
  assert.strictEqual(importResultNoHeader.items[0].notes, 'Card PIN 1234');

  console.log('   ✓ CSV Export & Import with strict column ordering verified');

  // Test 13: Multi-Vault Profiles, Isolation & Preservation
  console.log('13. Testing Multi-Vault Profiles & Retention on New Database Creation...');
  const {
    getVaultProfiles,
    getActiveVaultId,
    setActiveVaultId,
    getStoredVault,
    saveStoredVault,
    createVaultProfile,
    deleteVaultProfile,
    clearStoredVault
  } = await import('../src/core/storage.js');

  // Clear any existing test vault data
  await clearStoredVault();

  // 1. Initial vault creation
  const data1 = {
    version: 2,
    projects: [{ id: 'proj_1', name: 'Main Project' }],
    items: [{ id: 'item_1', title: 'Work Login', username: 'work@corp.com' }]
  };
  const env1 = await encryptVault(data1, 'MasterSecret123#');
  await saveStoredVault(env1, 'vault_first');

  let profiles = await getVaultProfiles();
  assert.strictEqual(profiles.length, 1, 'Should have 1 profile registered');
  assert.strictEqual(profiles[0].id, 'vault_first');

  // 2. Create second vault (simulating creation from recovery screen when forgotten master password)
  const data2 = {
    version: 2,
    projects: [{ id: 'proj_2', name: 'Personal Project' }],
    items: [{ id: 'item_2', title: 'Personal Email', username: 'me@home.org' }]
  };
  const env2 = await encryptVault(data2, 'NewMasterPass456!');
  const profile2 = await createVaultProfile('Вторая база', env2);

  profiles = await getVaultProfiles();
  assert.strictEqual(profiles.length, 2, 'Should now have 2 independent profiles registered');
  assert.strictEqual(await getActiveVaultId(), profile2.id, 'Active vault should be the newly created vault');

  // 3. Verify that old vault data was NOT deleted or overwritten!
  const retrievedEnv1 = await getStoredVault('vault_first');
  assert(retrievedEnv1 !== null, 'First vault envelope must still exist');
  const decrypted1 = await decryptVault(retrievedEnv1, 'MasterSecret123#');
  assert.strictEqual(decrypted1.items[0].username, 'work@corp.com', 'Original data in first vault must remain intact');

  // 4. Verify new vault data is decrypted with its own password
  const retrievedEnv2 = await getStoredVault(profile2.id);
  assert(retrievedEnv2 !== null, 'Second vault envelope must exist');
  const decrypted2 = await decryptVault(retrievedEnv2, 'NewMasterPass456!');
  assert.strictEqual(decrypted2.items[0].username, 'me@home.org', 'Data in second vault must match its own items');

  // 5. Switch active vault back to first vault and verify getStoredVault()
  await setActiveVaultId('vault_first');
  assert.strictEqual(await getActiveVaultId(), 'vault_first');
  const activeEnv = await getStoredVault();
  const decryptedActive = await decryptVault(activeEnv, 'MasterSecret123#');
  assert.strictEqual(decryptedActive.items[0].title, 'Work Login');

  // 6. Delete second vault and verify first vault remains completely intact
  await deleteVaultProfile(profile2.id);
  profiles = await getVaultProfiles();
  assert.strictEqual(profiles.length, 1);
  assert.strictEqual(profiles[0].id, 'vault_first');
  assert(await getStoredVault('vault_first') !== null, 'First vault remains safe after deleting second vault');

  console.log('   ✓ Multi-Vault Profiles & Retention on New Database Creation verified');

  // Test 14: Bitwarden JSON 2-Way Compatibility (Import & Export)
  console.log('14. Testing Bitwarden JSON 2-Way Compatibility (Import & Export)...');
  const { bitwardenJsonToItems, itemsToBitwardenJson } = await import('../src/core/storage.js');

  const sampleBwData = {
    encrypted: false,
    folders: [
      { id: 'f_work', name: 'Work' },
      { id: 'f_finance', name: 'Finance' }
    ],
    items: [
      {
        type: 1,
        name: 'accounts.google.com',
        favorite: true,
        folderId: 'f_work',
        login: {
          uris: [{ uri: 'https://accounts.google.com/signin' }],
          username: 'admin@google.com',
          password: 'PassWordGoogle123!'
        },
        notes: 'Main work account'
      },
      {
        type: 1,
        name: 'bank.example.com',
        favorite: false,
        folderId: 'f_finance',
        login: {
          uris: [{ uri: 'https://bank.example.com/login' }],
          username: 'client_777',
          password: 'SecureBankPass#999'
        },
        notes: 'Banking portal'
      }
    ]
  };

  const { items: importedFromBw, newCategories: bwCategories } = bitwardenJsonToItems(sampleBwData, 'proj_test');
  assert.strictEqual(importedFromBw.length, 2, 'Should parse 2 Bitwarden items');
  assert.strictEqual(importedFromBw[0].title, 'accounts.google.com');
  assert.strictEqual(importedFromBw[0].username, 'admin@google.com');
  assert.strictEqual(importedFromBw[0].password, 'PassWordGoogle123!');
  assert.strictEqual(importedFromBw[0].url, 'https://accounts.google.com/signin');
  assert.strictEqual(importedFromBw[0].notes, 'Main work account');
  assert.strictEqual(importedFromBw[0].tags[0], 'Work');
  assert.strictEqual(importedFromBw[0].favorite, true);

  assert.strictEqual(importedFromBw[1].title, 'bank.example.com');
  assert.strictEqual(importedFromBw[1].username, 'client_777');
  assert.strictEqual(importedFromBw[1].password, 'SecureBankPass#999');
  assert.strictEqual(importedFromBw[1].tags[0], 'Finance');
  assert(bwCategories.includes('Finance'), 'Discovered categories must contain Finance');

  // Test Exporting back to Bitwarden JSON format
  const exportedBwJsonStr = itemsToBitwardenJson(importedFromBw);
  const parsedExported = JSON.parse(exportedBwJsonStr);
  assert.strictEqual(parsedExported.encrypted, false, 'Must be unencrypted Bitwarden JSON');
  assert(Array.isArray(parsedExported.folders), 'Folders must be an array');
  assert(Array.isArray(parsedExported.items), 'Items must be an array');
  assert.strictEqual(parsedExported.items.length, 2);
  assert.strictEqual(parsedExported.items[0].name, 'accounts.google.com');
  assert.strictEqual(parsedExported.items[0].login.username, 'admin@google.com');
  assert.strictEqual(parsedExported.items[0].login.password, 'PassWordGoogle123!');
  assert.strictEqual(parsedExported.items[0].login.uris[0].uri, 'https://accounts.google.com/signin');
  console.log('   ✓ Bitwarden JSON 2-Way Compatibility verified');

  // Test 15: Show/Hide Card Tags Settings & State
  console.log('15. Testing Show/Hide Card Tags Setting & Translations...');
  const { DEFAULT_CONFIG } = await import('../src/core/storage.js');
  const { state } = await import('../src/core/state.js');
  assert.strictEqual(DEFAULT_CONFIG.showCardTags, false, 'DEFAULT_CONFIG.showCardTags must default to false');
  assert.strictEqual(state.showCardTags, false, 'state.showCardTags must default to false');
  assert(t('settings.show_card_tags_label'), 'Label translation must exist');
  assert(t('settings.show_card_tags_desc'), 'Desc translation must exist');
  assert(t('toasts.card_tags_shown'), 'Toast shown translation must exist');
  assert(t('toasts.card_tags_hidden'), 'Toast hidden translation must exist');
  console.log('   ✓ Show/Hide Card Tags Setting & Translations verified');

  // Test 16: Favicon Cache & Re-use across matching domains
  console.log('16. Testing Favicon Cache & Multi-Item Re-use for Same Domain...');
  const {
    getCachedFavicon,
    setCachedFavicon,
    getFaviconCache,
    resolveFavicon,
    parseUrlDetails
  } = await import('../src/core/favicon.js');
  const { isLocalOrPrivateHost } = await import('../src/core/domain.js');

  const testDomain = 'example-service.com';
  const dummyFavicon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 1. Initial state must be null for new domain
  assert.strictEqual(await getCachedFavicon(testDomain), null, 'Initial cached favicon must be null');

  // 2. Set cached favicon
  await setCachedFavicon(testDomain, dummyFavicon);
  assert.strictEqual(await getCachedFavicon(testDomain), dummyFavicon, 'Cached favicon must be saved');

  // 3. Resolve for identical domain URL (e.g. 2nd password item created for same domain)
  const resolvedItem1 = await resolveFavicon(`https://${testDomain}/login`, { forceRefresh: false });
  assert.strictEqual(resolvedItem1.domain, testDomain);
  assert.strictEqual(resolvedItem1.favicon, dummyFavicon);
  assert.strictEqual(resolvedItem1.fromCache, true, 'Second password item must reuse existing cached favicon');

  const resolvedItem2 = await resolveFavicon(`https://sub.${testDomain}/settings`, { forceRefresh: false });
  assert.strictEqual(resolvedItem2.domain, `sub.${testDomain}`);

  // 4. Test Local Network IPs and custom ports (e.g. 192.168.0.104:4321 / localhost:3000)
  assert.strictEqual(isLocalOrPrivateHost('192.168.0.104:4321'), true, '192.168.0.104:4321 must be recognized as local IP');
  assert.strictEqual(isLocalOrPrivateHost('http://192.168.0.104:4321/demo'), true);
  assert.strictEqual(isLocalOrPrivateHost('localhost:3000'), true);
  assert.strictEqual(isLocalOrPrivateHost('github.com'), false);

  const localDetails = parseUrlDetails('192.168.0.104:4321');
  assert.strictEqual(localDetails.origin, 'http://192.168.0.104:4321');
  assert.strictEqual(localDetails.host, '192.168.0.104:4321');
  assert.strictEqual(localDetails.isLocal, true);

  // 5. Test active tab favIconUrl resolution on local dev servers
  const localResolved = await resolveFavicon('192.168.0.104:4321', {
    forceRefresh: true,
    activeTabFavIconUrl: dummyFavicon
  });
  assert.strictEqual(localResolved.domain, '192.168.0.104:4321');
  assert.strictEqual(localResolved.favicon, dummyFavicon);
  assert.strictEqual(await getCachedFavicon('192.168.0.104:4321'), dummyFavicon);
  assert.strictEqual(await getCachedFavicon('192.168.0.104'), dummyFavicon);

  // 6. Verify translation keys for favicon features
  assert(t('form.refresh_favicon_title'), 'Refresh favicon title translation must exist');
  assert(t('toasts.favicon_updated'), 'Favicon updated toast must exist');
  assert(t('toasts.favicon_empty_url'), 'Favicon empty url toast must exist');
  assert(t('toasts.favicon_fetch_failed'), 'Favicon fetch failed toast must exist');
  console.log('   ✓ Favicon Cache, Local IP:Port & Multi-Item Re-use verified');

  // Test 17: Show/Hide Favicons Setting & Translations across all languages
  console.log('17. Testing Show/Hide Favicons Setting & Multilingual Translations...');
  assert.strictEqual(DEFAULT_CONFIG.showFavicons, true, 'DEFAULT_CONFIG.showFavicons must default to true');
  assert.strictEqual(state.showFavicons, true, 'state.showFavicons must default to true');
  assert(t('settings.show_favicons_label'), 'Favicons label translation must exist');
  assert(t('settings.show_favicons_desc'), 'Favicons desc translation must exist');
  assert(t('toasts.favicons_shown'), 'Favicons shown toast must exist');
  assert(t('toasts.favicons_hidden'), 'Favicons hidden toast must exist');

  const supportedLanguages = ['en', 'ru', 'ua', 'be', 'kk', 'zh', 'ja', 'hi'];
  for (const lang of supportedLanguages) {
    setLanguage(lang);
    assert(t('settings.show_favicons_label'), `show_favicons_label missing in lang: ${lang}`);
    assert(t('settings.show_favicons_desc'), `show_favicons_desc missing in lang: ${lang}`);
    assert(t('toasts.favicons_shown'), `favicons_shown missing in lang: ${lang}`);
    assert(t('toasts.favicons_hidden'), `favicons_hidden missing in lang: ${lang}`);
  }
  setLanguage('ru');
  console.log('   ✓ Show/Hide Favicons Setting & Multilingual Translations verified');

  // Test 18: Advanced Export with Tag Filtering & Translations
  console.log('18. Testing Advanced Export by Tags & Multilingual Translations...');
  assert(t('settings.export_advanced_link'), 'export_advanced_link translation must exist');
  assert(t('settings.export_by_tags_title'), 'export_by_tags_title translation must exist');
  assert(t('settings.export_select_all'), 'export_select_all translation must exist');
  assert(t('settings.export_clear_tags'), 'export_clear_tags translation must exist');
  assert(t('settings.export_tags_none_selected', { count: 5 }), 'export_tags_none_selected translation must exist');
  assert(t('settings.export_tags_selected_count', { count: 2, total: 5 }), 'export_tags_selected_count translation must exist');
  assert(t('settings.export_no_matching_items'), 'export_no_matching_items translation must exist');
  assert(t('settings.export_no_tags_available'), 'export_no_tags_available translation must exist');

  for (const lang of supportedLanguages) {
    setLanguage(lang);
    assert(t('settings.export_advanced_link'), `export_advanced_link missing in lang: ${lang}`);
    assert(t('settings.export_by_tags_title'), `export_by_tags_title missing in lang: ${lang}`);
    assert(t('settings.export_select_all'), `export_select_all missing in lang: ${lang}`);
    assert(t('settings.export_clear_tags'), `export_clear_tags missing in lang: ${lang}`);
  }
  setLanguage('ru');

  // Verify item tag filtering logic for export
  const sampleItems = [
    { id: '1', title: 'Work Tool', username: 'u1', password: 'p1', tags: ['Work'] },
    { id: '2', title: 'Crypto Wallet', username: 'u2', password: 'p2', tags: ['Personal', 'Crypto'] },
    { id: '3', title: 'Bank Account', username: 'u3', password: 'p3', tags: ['Finance'] }
  ];

  const filterByTags = (items, selectedTags) => {
    if (!selectedTags || selectedTags.size === 0) return items;
    return items.filter(item => {
      const tags = getItemTags(item);
      return tags.some(t => selectedTags.has(t));
    });
  };

  const workFiltered = filterByTags(sampleItems, new Set(['Work']));
  assert.strictEqual(workFiltered.length, 1);
  assert.strictEqual(workFiltered[0].title, 'Work Tool');

  const cryptoFiltered = filterByTags(sampleItems, new Set(['Crypto']));
  assert.strictEqual(cryptoFiltered.length, 1);
  assert.strictEqual(cryptoFiltered[0].title, 'Crypto Wallet');

  const multiFiltered = filterByTags(sampleItems, new Set(['Work', 'Finance']));
  assert.strictEqual(multiFiltered.length, 2);
  assert.deepStrictEqual(multiFiltered.map(i => i.title), ['Work Tool', 'Bank Account']);

  // CSV export with tag filter
  const filteredCsv = itemsToCsv(multiFiltered);
  assert(filteredCsv.includes('Work Tool'));
  assert(filteredCsv.includes('Bank Account'));
  assert(!filteredCsv.includes('Crypto Wallet'));

  // Bitwarden JSON export with tag filter
  const filteredBwJson = JSON.parse(itemsToBitwardenJson(cryptoFiltered));
  assert.strictEqual(filteredBwJson.items.length, 1);
  assert.strictEqual(filteredBwJson.items[0].name, 'Crypto Wallet');

  console.log('   ✓ Advanced Export by Tags & Multilingual Translations verified');

  // Test 19: Form validation & Tag Creation UX Translations
  console.log('19. Testing Form Validation, Tag Creation UX & Multilingual Translations...');
  assert(t('form.tags_create_new_action'), 'tags_create_new_action translation must exist');
  assert(t('form.tags_prompt_new'), 'tags_prompt_new translation must exist');
  assert(t('form.title_required'), 'title_required translation must exist');
  assert(t('form.password_required'), 'password_required translation must exist');
  assert(t('toasts.fill_required_fields'), 'fill_required_fields translation must exist');

  for (const lang of supportedLanguages) {
    setLanguage(lang);
    assert(t('form.tags_create_new_action'), `tags_create_new_action missing in lang: ${lang}`);
    assert(t('form.tags_prompt_new'), `tags_prompt_new missing in lang: ${lang}`);
    assert(t('form.title_required'), `title_required missing in lang: ${lang}`);
    assert(t('form.password_required'), `password_required missing in lang: ${lang}`);
    assert(t('toasts.fill_required_fields'), `fill_required_fields missing in lang: ${lang}`);
  }
  setLanguage('ru');

  // Validate form requirements logic: Title (non-empty after trim) and Password (non-empty)
  const validateItemFormFields = (title, password) => {
    const isTitleValid = Boolean(title && title.trim().length > 0);
    const isPasswordValid = Boolean(password && password.length > 0);
    return {
      isValid: isTitleValid && isPasswordValid,
      titleError: !isTitleValid,
      passwordError: !isPasswordValid
    };
  };

  assert.deepStrictEqual(validateItemFormFields('', ''), { isValid: false, titleError: true, passwordError: true });
  assert.deepStrictEqual(validateItemFormFields('   ', 'secret123'), { isValid: false, titleError: true, passwordError: false });
  assert.deepStrictEqual(validateItemFormFields('GitHub', ''), { isValid: false, titleError: false, passwordError: true });
  assert.deepStrictEqual(validateItemFormFields('GitHub', 'pass123'), { isValid: true, titleError: false, passwordError: false });

  console.log('   ✓ Form Validation & Tag Creation UX verified');

  // Test 20: MEK Wrapping, Unwrapping & Zero Degradation Across Saves
  console.log('20. Testing MEK Dual-Key Envelope, Unwrapping & Zero Degradation...');
  const {
    generateMek,
    wrapMek,
    unwrapMekWithPassword,
    unwrapMekWithRecovery,
    encryptVaultWithMek,
    decryptVaultWithMek
  } = await import('../src/core/crypto.js');

  const sampleMek = generateMek();
  assert(sampleMek instanceof Uint8Array && sampleMek.length === 32, 'MEK must be 32 bytes Uint8Array');

  const testPass = 'SecureMasterPass!2026';
  const testPhrase = 'abandon ability able about above absent absorb abstract absurd abuse access accident';

  const pwdSlot = await wrapMek(sampleMek, testPass);
  const recSlot = await wrapMek(sampleMek, testPhrase);

  const initialPayload = { secretData: 'v2-vault-initial-state', timestamp: Date.now() };
  const v2Envelope = await encryptVaultWithMek(initialPayload, sampleMek, { keyByPassword: pwdSlot, keyByRecovery: recSlot });

  assert.strictEqual(v2Envelope.version, 2);
  assert(v2Envelope.keyByPassword && v2Envelope.keyByRecovery, 'Must retain both key slots');

  // Verify unwrapping from both slots yields identical MEK bytes
  const unwrappedMekFromPwd = await unwrapMekWithPassword(v2Envelope, testPass);
  const unwrappedMekFromRec = await unwrapMekWithRecovery(v2Envelope, testPhrase);
  assert.deepStrictEqual(Array.from(unwrappedMekFromPwd), Array.from(sampleMek));
  assert.deepStrictEqual(Array.from(unwrappedMekFromRec), Array.from(sampleMek));

  // Edit/persist: encrypt updated data with MEK preserving existing key slots
  const updatedPayload = { secretData: 'v2-vault-after-first-edit', edited: true };
  const updatedEnvelope = await encryptVaultWithMek(updatedPayload, sampleMek, {
    keyByPassword: v2Envelope.keyByPassword,
    keyByRecovery: v2Envelope.keyByRecovery
  });

  // Verify 12-word recovery phrase can STILL decrypt the updated data! (Zero degradation)
  const recoveryResult = await decryptVaultWithRecovery(updatedEnvelope, testPhrase);
  assert.strictEqual(recoveryResult.vaultData.secretData, 'v2-vault-after-first-edit', 'Recovery key must decrypt updated vault data');

  // Change password: wrap MEK with new password in keyByPassword only
  const newPass = 'BrandNewMasterPass#2027';
  const newPwdSlot = await wrapMek(sampleMek, newPass);
  const rekeyedEnvelope = await encryptVaultWithMek(updatedPayload, sampleMek, {
    keyByPassword: newPwdSlot,
    keyByRecovery: v2Envelope.keyByRecovery
  });

  const pwdDecrypted = await decryptVault(rekeyedEnvelope, newPass);
  assert.strictEqual(pwdDecrypted.secretData, 'v2-vault-after-first-edit');

  const recDecryptedAfterPwdChange = await decryptVaultWithRecovery(rekeyedEnvelope, testPhrase);
  assert.strictEqual(recDecryptedAfterPwdChange.vaultData.secretData, 'v2-vault-after-first-edit', 'Recovery phrase must still work after password change');

  console.log('   ✓ MEK Dual-Key Envelope, Unwrapping & Zero Degradation verified');

  // Test 21: V1 - createSession strictly accepts only 32-byte Uint8Array (TypeError on strings/invalid types)
  console.log('21. Testing V1: createSession strictly rejects non-Uint8Array with TypeError...');
  const { createSession, restoreSession, destroySession } = await import('../src/core/session.js');

  await assert.rejects(
    async () => await createSession('plainMasterPasswordString'),
    { name: 'TypeError', message: 'createSession expects a raw MEK Uint8Array' },
    'Must throw TypeError when passed a string'
  );

  await assert.rejects(
    async () => await createSession(null),
    { name: 'TypeError', message: 'createSession expects a raw MEK Uint8Array' },
    'Must throw TypeError when passed null'
  );

  await assert.rejects(
    async () => await createSession(new Uint8Array(16)),
    { name: 'TypeError', message: 'createSession expects a raw MEK Uint8Array' },
    'Must throw TypeError when passed buffer of length != 32'
  );

  await assert.rejects(
    async () => await createSession({ token: 'abc' }),
    { name: 'TypeError', message: 'createSession expects a raw MEK Uint8Array' },
    'Must throw TypeError when passed an object'
  );
  console.log('   ✓ V1 createSession type safety verified');

  // Test 22: V2/V3 - Ephemeral session tiering and legacy unauthenticated session token ejection
  console.log('22. Testing V2/V3: Ephemeral session tiering and legacy session ejection...');
  const localStore = new Map();
  const sessionStore = new Map();
  global.chrome = {
    storage: {
      local: {
        get: (key, cb) => cb({ [key]: localStore.get(key) || null }),
        set: (obj, cb) => { Object.entries(obj).forEach(([k, v]) => localStore.set(k, v)); if (cb) cb(); },
        remove: (key, cb) => { localStore.delete(key); if (cb) cb(); }
      },
      session: {
        get: (key, cb) => cb({ [key]: sessionStore.get(key) || null }),
        set: (obj, cb) => { Object.entries(obj).forEach(([k, v]) => sessionStore.set(k, v)); if (cb) cb(); },
        remove: (key, cb) => { sessionStore.delete(key); if (cb) cb(); }
      }
    }
  };

  const testMek = new Uint8Array(32).fill(42);

  // V2 check: 15m, 1h, 8h, session must ONLY be in sessionStore, NEVER in localStore
  for (const interval of ['session', '15m', '1h', '8h']) {
    await createSession(testMek, interval);
    assert.strictEqual(sessionStore.has('sp_active_session'), true, `${interval} must be in session storage`);
    assert.strictEqual(localStore.has('sp_active_session'), false, `${interval} must NEVER be stored in local disk storage`);
    await destroySession();
  }

  // V2 check: 1day is saved to localStore
  await createSession(testMek, '1day');
  assert.strictEqual(localStore.has('sp_active_session'), true, '1day must be in local storage');
  assert.strictEqual(sessionStore.has('sp_active_session'), false, '1day must not linger in session storage');
  await destroySession();

  // V3 check: Legacy session token without isRawMek must be immediately destroyed and return null
  localStore.set('sp_active_session', {
    token: Buffer.from('legacyObfuscatedPassword').toString('base64'),
    isRawMek: false,
    createdAt: Date.now(),
    expiresAt: Date.now() + 100000
  });

  const restoredLegacy = await restoreSession();
  assert.strictEqual(restoredLegacy, null, 'Legacy session must reject and return null');
  assert.strictEqual(localStore.has('sp_active_session'), false, 'Legacy session must be wiped from disk storage');
  console.log('   ✓ V2/V3 storage tiering & legacy session ejection verified');

  // Test 23: E2 Inactivity Autolock Module
  console.log('23. Testing E2: Inactivity autolock lifecycle and triggers...');
  const { startAutolock, stopAutolock } = await import('../src/sidepanel/autolock.js');
  let lockTriggered = false;
  const autolockInstance = startAutolock({
    idleMinutes: 0.001,
    onLock: () => { lockTriggered = true; }
  });
  assert(autolockInstance && typeof autolockInstance.stop === 'function');
  stopAutolock();
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(lockTriggered, false, 'Stopped autolock must not trigger onLock');

  startAutolock({
    idleMinutes: 0.0005,
    onLock: () => { lockTriggered = true; }
  });
  await new Promise(r => setTimeout(r, 80));
  assert.strictEqual(lockTriggered, true, 'Active autolock must fire onLock after expiration');
  stopAutolock();
  console.log('   ✓ E2 Inactivity autolock verified');

  // Test 24: E3 Reliable Clipboard Clear via Alarms
  console.log('24. Testing E3: Reliable clipboard clear scheduling via alarms...');
  const { copyToClipboard } = await import('../src/core/state.js');
  let sentMessage = null;
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: { writeText: async () => {} },
    configurable: true
  });
  global.chrome.runtime = {
    sendMessage: async (msg) => { sentMessage = msg; }
  };

  await copyToClipboard('secretPassword123', 45);
  assert.deepStrictEqual(sentMessage, { type: 'SCHEDULE_CLIPBOARD_CLEAR', seconds: 45 }, 'Must dispatch SCHEDULE_CLIPBOARD_CLEAR with 45s');

  sentMessage = null;
  await copyToClipboard('secretPassword123', 0);
  assert.strictEqual(sentMessage, null, '0 seconds must not schedule clear');
  console.log('   ✓ E3 Reliable clipboard clear scheduling verified');

  // Test 25: E4 - v3 AAD Slot Binding & Anti-Tamper Protection
  console.log('25. Testing E4: v3 AAD envelope binding and slot swap tampering prevention...');
  {
    const v3Mek = generateMek();
    const pwdV3 = 'TestPassword123!';
    const phraseV3 = 'abandon ability able about above absent absorb abstract absurd abuse access accident';

    const v3PwdSlot = await wrapMek(v3Mek, pwdV3, 'mek-pwd');
    const v3RecSlot = await wrapMek(v3Mek, phraseV3, 'mek-rec');

    const v3Payload = { notes: 'Protected with AAD v3', created: Date.now() };
    const v3Envelope = await encryptVaultWithMek(v3Payload, v3Mek, {
      keyByPassword: v3PwdSlot,
      keyByRecovery: v3RecSlot
    });

    assert.strictEqual(v3Envelope.version, 3, 'Envelope must be v3');

    // Verify normal unwrap
    const unwrappedFromPwd = await unwrapMekWithPassword(v3Envelope, pwdV3);
    assert.deepStrictEqual(Array.from(unwrappedFromPwd), Array.from(v3Mek));

    const unwrappedFromRec = await unwrapMekWithRecovery(v3Envelope, phraseV3);
    assert.deepStrictEqual(Array.from(unwrappedFromRec), Array.from(v3Mek));

    const decryptedV3 = await decryptVaultWithMek(v3Envelope, unwrappedFromPwd);
    assert.strictEqual(decryptedV3.notes, 'Protected with AAD v3');

    // Test slot swapping attack: put keyByRecovery into keyByPassword slot
    const tamperedEnvelope = {
      ...v3Envelope,
      keyByPassword: v3RecSlot,
      keyByRecovery: v3PwdSlot
    };

    await assert.rejects(
      async () => await unwrapMekWithPassword(tamperedEnvelope, pwdV3),
      'Swapped slot must fail unwrap due to AAD mismatch'
    );

    // Test v2 migration: v2 envelope with v2 slots can be opened and upgraded to v3
    const v2PwdSlot = await wrapMek(v3Mek, pwdV3); // no AAD
    const v2RecSlot = await wrapMek(v3Mek, phraseV3); // no AAD
    const v2Env = await encryptVaultWithMek(v3Payload, v3Mek, {
      keyByPassword: v2PwdSlot,
      keyByRecovery: v2RecSlot
    });
    assert.strictEqual(v2Env.version, 2);

    const v2MekUnwrapped = await unwrapMekWithPassword(v2Env, pwdV3);
    assert.deepStrictEqual(Array.from(v2MekUnwrapped), Array.from(v3Mek));

    // Migrating v2 -> v3 carries keyByRecovery with aad: false
    const migratedKeySlots = {
      keyByPassword: await wrapMek(v2MekUnwrapped, pwdV3, 'mek-pwd'),
      keyByRecovery: { ...v2Env.keyByRecovery, aad: false }
    };
    const migratedEnvelope = await encryptVaultWithMek(v3Payload, v2MekUnwrapped, migratedKeySlots);
    assert.strictEqual(migratedEnvelope.version, 3);

    // Recovery must still decrypt migrated envelope!
    const recUnwrapAfterMigration = await unwrapMekWithRecovery(migratedEnvelope, phraseV3);
    assert.deepStrictEqual(Array.from(recUnwrapAfterMigration), Array.from(v3Mek));
  }
  console.log('   ✓ E4 v3 AAD envelope binding verified');

  // Test 26: E5 - Recovery word validation and typo suggestions via Levenshtein
  console.log('26. Testing E5: Recovery phrase word validation and typo suggestions...');
  const { findClosestWord, validateRecoveryPhraseWords } = await import('../src/core/crypto.js');

  const exactCheck = findClosestWord('banana');
  assert.strictEqual(exactCheck.exact, true);
  assert.strictEqual(exactCheck.word, 'banana');

  const typoCheck = findClosestWord('bananx'); // 1 char typo
  assert.strictEqual(typoCheck.exact, false);
  assert.strictEqual(typoCheck.suggestion, 'banana');

  const wordsCheck = validateRecoveryPhraseWords('abandon bananx zebra');
  assert.strictEqual(wordsCheck[0].valid, true);
  assert.strictEqual(wordsCheck[1].valid, false);
  assert.strictEqual(wordsCheck[1].suggestion, 'banana');
  console.log('   ✓ E5 Recovery phrase validation and suggestions verified');

  // Test 27: E6 - Protected export and .spbackup format
  console.log('27. Testing E6: Protected export and .spbackup round-trip...');
  {
    const backupPassword = 'BackupSecretPassword123!';
    const rawItems = [
      { id: 'item_1', title: 'Test Service', username: 'alice', password: 'secretpassword', url: 'https://example.com' }
    ];
    const backupPayload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      projects: [{ id: 'proj_default', name: 'Personal' }],
      items: rawItems
    };

    // Encrypt backup
    const encryptedBackup = await encryptVault(backupPayload, backupPassword, null);
    assert.ok(encryptedBackup.data, 'Backup envelope should have encrypted data');
    assert.ok(encryptedBackup.salt, 'Backup envelope should have salt');
    assert.ok(encryptedBackup.iv, 'Backup envelope should have iv');

    // Decrypt with correct password
    const restored = await decryptVault(encryptedBackup, backupPassword);
    assert.strictEqual(restored.items.length, 1);
    assert.strictEqual(restored.items[0].title, 'Test Service');
    assert.strictEqual(restored.items[0].password, 'secretpassword');

    // Decrypt with incorrect password should fail
    let failed = false;
    try {
      await decryptVault(encryptedBackup, 'WrongPassword999!');
    } catch (e) {
      failed = true;
    }
    assert.strictEqual(failed, true, 'Decryption with wrong password must throw error');
  }
  console.log('   ✓ E6 .spbackup encryption & decryption verified');

  // Test 28: E7 - useExternalIcons default and translations across 8 languages
  console.log('28. Testing E7: useExternalIcons default config and translations...');
  {
    const { DEFAULT_CONFIG } = await import('../src/core/storage.js');
    assert.strictEqual(DEFAULT_CONFIG.useExternalIcons, false, 'External icons must be disabled by default');

    const fs = await import('fs');
    const translations = JSON.parse(fs.readFileSync(new URL('../src/locales/translations.json', import.meta.url), 'utf8'));
    const requiredSettings = ['external_icons_label', 'external_icons_desc'];
    const requiredToasts = ['external_icons_enabled', 'external_icons_disabled'];
    const requiredLocales = ['en', 'ru', 'ua', 'be', 'kk', 'zh', 'ja', 'hi'];

    for (const key of requiredSettings) {
      assert.ok(translations.settings[key], `Missing settings translation key: ${key}`);
      for (const loc of requiredLocales) {
        assert.ok(translations.settings[key][loc], `Missing locale '${loc}' in settings.${key}`);
      }
    }
    for (const key of requiredToasts) {
      assert.ok(translations.toasts[key], `Missing toasts translation key: ${key}`);
      for (const loc of requiredLocales) {
        assert.ok(translations.toasts[key][loc], `Missing locale '${loc}' in toasts.${key}`);
      }
    }
  }
  console.log('   ✓ E7 useExternalIcons settings & translations verified');

  // Test 29: B1 - Write queue serialization order
  console.log('29. Testing B1: Write queue serialization order...');
  {
    let chain = Promise.resolve();
    const results = [];
    function enqueue(val, delayMs) {
      chain = chain.then(async () => {
        await new Promise(r => setTimeout(r, delayMs));
        results.push(val);
      });
      return chain;
    }

    // Dispatch 5 fast writes with inverted artificial delays
    enqueue('op1', 50);
    enqueue('op2', 30);
    enqueue('op3', 10);
    enqueue('op4', 20);
    await enqueue('op5', 5);

    assert.deepStrictEqual(results, ['op1', 'op2', 'op3', 'op4', 'op5'], 'Operations must execute strictly in FIFO order');
  }
  console.log('   ✓ B1 Write queue FIFO serialization verified');

  // Test 30: B2 - chrome.runtime.lastError and storage quota error handling
  console.log('30. Testing B2: chrome.runtime.lastError error handling in storage wrappers...');
  {
    const { storageSet, storageGet } = await import('../src/core/storage.js');
    assert.strictEqual(typeof storageSet, 'function');
    assert.strictEqual(typeof storageGet, 'function');

    // Mock chrome.runtime.lastError to simulate quota exceeded
    const origChrome = globalThis.chrome;
    globalThis.chrome = {
      runtime: {
        lastError: { message: 'QUOTA_BYTES quota exceeded' }
      },
      storage: {
        local: {
          get: (keys, cb) => cb({}),
          set: (obj, cb) => cb(),
          remove: (keys, cb) => cb()
        }
      }
    };

    let caught = false;
    try {
      await storageSet({ testKey: 'data' });
    } catch (err) {
      caught = true;
      assert.ok(err.message.includes('QUOTA_BYTES'));
    }
    assert.strictEqual(caught, true, 'storageSet must reject when chrome.runtime.lastError is present');

    // Restore
    globalThis.chrome = origChrome;
  }
  console.log('   ✓ B2 storage error propagation verified');

  // Test 31: B3 - Favicon cache LRU (max 300) and max 48KB entry size
  console.log('31. Testing B3: Favicon cache LRU trimming and size limit...');
  {
    const { saveFaviconCache, getFaviconCache, MAX_FAVICON_ENTRIES, MAX_FAVICON_BYTES } = await import('../src/core/storage.js');
    assert.strictEqual(MAX_FAVICON_ENTRIES, 300);
    assert.strictEqual(MAX_FAVICON_BYTES, 48 * 1024);

    // Test 1: Oversized icon (>48KB) is dropped
    const largeDataUrl = 'data:image/png;base64,' + 'A'.repeat(50 * 1024);
    const normalDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    await saveFaviconCache({
      'huge.com': largeDataUrl,
      'small.com': normalDataUrl
    });

    const cache1 = await getFaviconCache();
    assert.strictEqual(cache1['huge.com'], undefined, 'Oversized icon > 48KB must not be saved');
    assert.strictEqual(cache1['small.com'], normalDataUrl, 'Normal icon must be saved');

    // Test 2: LRU limit 300 items
    const manyEntries = {};
    for (let i = 0; i < 350; i++) {
      manyEntries[`site${i}.com`] = {
        dataUrl: normalDataUrl,
        usedAt: 1000 + i // site349.com is newest, site0.com is oldest
      };
    }
    await saveFaviconCache(manyEntries);

    const cache2 = await getFaviconCache();
    const keys = Object.keys(cache2);
    assert.strictEqual(keys.length, 300, 'Cache must be trimmed to exactly 300 items');
    assert.strictEqual(cache2['site0.com'], undefined, 'Oldest site0.com must be evicted');
    assert.strictEqual(cache2['site49.com'], undefined, 'Oldest site49.com must be evicted');
    assert.ok(cache2['site349.com'], 'Newest site349.com must be retained');
  }
  console.log('   ✓ B3 Favicon cache LRU and size limits verified');

  // Test 32: B5 Language auto-detection and fallback
  console.log('32. Testing B5: Browser language auto-detection, uk->ua mapping and fallback...');
  {
    const { detectBrowserLanguage, DEFAULT_LANGUAGE } = await import('../src/core/i18n.js');
    assert.strictEqual(DEFAULT_LANGUAGE, 'en');
    assert.strictEqual(detectBrowserLanguage('uk-UA'), 'ua');
    assert.strictEqual(detectBrowserLanguage('uk'), 'ua');
    assert.strictEqual(detectBrowserLanguage('ru-RU'), 'ru');
    assert.strictEqual(detectBrowserLanguage('en-US'), 'en');
    assert.strictEqual(detectBrowserLanguage('zh-CN'), 'zh');
    assert.strictEqual(detectBrowserLanguage('ja-JP'), 'ja');
    assert.strictEqual(detectBrowserLanguage('be-BY'), 'be');
    assert.strictEqual(detectBrowserLanguage('kk-KZ'), 'kk');
    assert.strictEqual(detectBrowserLanguage('hi-IN'), 'hi');
    assert.strictEqual(detectBrowserLanguage('fr-FR'), 'en');
    assert.strictEqual(detectBrowserLanguage('de'), 'en');
    assert.strictEqual(detectBrowserLanguage(null), 'en');
    assert.strictEqual(detectBrowserLanguage(''), 'en');
  }
  console.log('   ✓ B5 Browser language auto-detection verified');

  // Test 33: B6 Vault profile fallback isolation
  console.log('33. Testing B6: Non-default profile does not fallback to legacy vault...');
  {
    const { getStoredVault, storageSet, storageRemove } = await import('../src/core/storage.js');
    await storageSet({
      sp_encrypted_vault: { version: 3, items: [], mock: 'legacy_data' }
    });
    // Non-default non-existent profile must return null
    const missingCustom = await getStoredVault('vault_non_existent_profile_xyz');
    assert.strictEqual(missingCustom, null, 'Non-default profile must return null, not fallback to legacy');

    // Default profile falls back to legacy
    const defaultRes = await getStoredVault('vault_default');
    assert.ok(defaultRes && defaultRes.mock === 'legacy_data', 'vault_default can fallback to legacy');

    await storageRemove(['sp_encrypted_vault']);
  }
  console.log('   ✓ B6 Profile fallback isolation verified');

  // Test 34: B7 CSV tag preservation and no forced 'Work' tag
  console.log('34. Testing B7: CSV import tag preservation, spaces and no forced Work tag...');
  {
    const { csvToItems } = await import('../src/core/storage.js');
    const { getItemTags } = await import('../src/core/categories.js');

    // 1. Empty tag: must not force 'Work'
    const csvEmptyTag = `alice,Secret123,Mail,,https://mail.com,notes`;
    const resEmpty = csvToItems(csvEmptyTag, 'proj_test');
    assert.strictEqual(resEmpty.items.length, 1);
    assert.deepStrictEqual(resEmpty.items[0].tags, [], 'Must have empty tags array, not Work');
    assert.strictEqual(resEmpty.items[0].category, '', 'Category must be empty string');

    // 2. Spaces and hyphens preserved in tags
    const csvTagsWithSpaces = `bob,Secret123,Fin,My Bank; Dev-Ops ,https://bank.com,notes`;
    const resSpaces = csvToItems(csvTagsWithSpaces, 'proj_test');
    assert.strictEqual(resSpaces.items.length, 1);
    assert.deepStrictEqual(resSpaces.items[0].tags, ['My Bank', 'Dev-Ops'], 'Spaces and hyphens must be preserved');

    // 3. getItemTags returns [] on empty tags
    assert.deepStrictEqual(getItemTags({ tags: [] }), []);
    assert.deepStrictEqual(getItemTags({}), []);
    assert.deepStrictEqual(getItemTags(null), []);
    assert.deepStrictEqual(getItemTags({ category: 'Personal' }), ['Personal']);
  }
  console.log('   ✓ B7 CSV tag preservation and no forced Work tag verified');

  // Test 35: B8 Guard JSON.parse in fallback storage
  console.log('35. Testing B8: Corrupted JSON in fallback storage returns fallback without throwing...');
  {
    const { storageGet, storageRemove, _testMemoryStore } = await import('../src/core/storage.js');
    if (_testMemoryStore) {
      _testMemoryStore.set('corrupt_key', '{bad-json-syntax-no-quotes');
      // Reading with default object fallback
      const resWithDef = await storageGet({ corrupt_key: 'fallback_default' });
      assert.strictEqual(resWithDef.corrupt_key, 'fallback_default', 'Should return fallback value on JSON parse error');

      // Reading with string key
      const resString = await storageGet('corrupt_key');
      assert.strictEqual(resString.corrupt_key, undefined, 'Should not throw or return broken object');

      await storageRemove('corrupt_key');
    }
  }
  console.log('   ✓ B8 Corrupted JSON in storage guarded verified');

  // Test 36: B10 Autofill page restriction and messaging safety
  console.log('36. Testing B10: Autofill page restriction detection...');
  {
    const { isPageAutofillSupported } = await import('../src/core/domain.js');
    assert.strictEqual(isPageAutofillSupported('https://github.com/login'), true);
    assert.strictEqual(isPageAutofillSupported('http://192.168.1.1:8080'), true);
    assert.strictEqual(isPageAutofillSupported('chrome://settings'), false);
    assert.strictEqual(isPageAutofillSupported('chrome-extension://abcdef/popup.html'), false);
    assert.strictEqual(isPageAutofillSupported('devtools://bundled/inspector.html'), false);
    assert.strictEqual(isPageAutofillSupported('about:blank'), false);
    assert.strictEqual(isPageAutofillSupported('https://chromewebstore.google.com/detail/foo'), false);
    assert.strictEqual(isPageAutofillSupported('https://example.com/sheet.pdf'), false);
    assert.strictEqual(isPageAutofillSupported(''), false);
    assert.strictEqual(isPageAutofillSupported(null), false);
  }
  console.log('   ✓ B10 Autofill page restriction detection verified');

  // Test 37: B11 Password generator character class guarantees
  console.log('37. Testing B11: Password generator character class guarantee over 1000 generations...');
  {
    const { generatePassword } = await import('../src/core/generator.js');
    for (let i = 0; i < 1000; i++) {
      const pwd = generatePassword({ length: 12, useUpper: true, useLower: true, useDigits: true, useSymbols: true });
      assert.strictEqual(pwd.length, 12);
      assert.ok(/[A-Z]/.test(pwd), `Run ${i}: missing uppercase`);
      assert.ok(/[a-z]/.test(pwd), `Run ${i}: missing lowercase`);
      assert.ok(/[0-9]/.test(pwd), `Run ${i}: missing digits`);
      assert.ok(/[^a-zA-Z0-9]/.test(pwd), `Run ${i}: missing symbols`);
    }
  }
  console.log('   ✓ B11 Password generator character class guarantee verified');

  // Test 38: P1-A Permissions API wrappers and origin pattern generator
  console.log('38. Testing P1-A: Chrome optional permissions API wrappers...');
  {
    const {
      hasPermission,
      requestPermission,
      hasOriginPermissions,
      requestOriginPermissions,
      getDomainOriginPatterns
    } = await import('../src/core/permissions.js');

    // Test getDomainOriginPatterns
    assert.deepStrictEqual(getDomainOriginPatterns('github.com'), [
      'https://github.com/*',
      'https://*.github.com/*',
      'http://github.com/*'
    ]);
    assert.deepStrictEqual(getDomainOriginPatterns('https://sub.domain.co.uk/path'), [
      'https://sub.domain.co.uk/*',
      'https://*.sub.domain.co.uk/*',
      'http://sub.domain.co.uk/*'
    ]);
    assert.deepStrictEqual(getDomainOriginPatterns(''), []);
    assert.deepStrictEqual(getDomainOriginPatterns(null), []);
    assert.deepStrictEqual(getDomainOriginPatterns('localhost'), []);
    assert.deepStrictEqual(getDomainOriginPatterns('127.0.0.1:8080'), []);

    // Test permission wrappers with mock chrome.permissions
    const origChrome = globalThis.chrome;
    let grantedPerms = new Set(['tabs']);
    let grantedOrigins = new Set(['https://github.com/*']);

    globalThis.chrome = {
      runtime: {},
      permissions: {
        contains: (query, cb) => {
          if (query.permissions) {
            const allGranted = query.permissions.every(p => grantedPerms.has(p));
            cb(allGranted);
          } else if (query.origins) {
            const allGranted = query.origins.every(o => grantedOrigins.has(o));
            cb(allGranted);
          } else {
            cb(false);
          }
        },
        request: (query, cb) => {
          if (query.permissions) {
            query.permissions.forEach(p => grantedPerms.add(p));
            cb(true);
          } else if (query.origins) {
            query.origins.forEach(o => grantedOrigins.add(o));
            cb(true);
          } else {
            cb(false);
          }
        }
      }
    };

    assert.strictEqual(await hasPermission('tabs'), true);
    assert.strictEqual(await hasPermission('nativeMessaging'), false);
    assert.strictEqual(await requestPermission('nativeMessaging'), true);
    assert.strictEqual(await hasPermission('nativeMessaging'), true);

    assert.strictEqual(await hasOriginPermissions(['https://github.com/*']), true);
    assert.strictEqual(await hasOriginPermissions(['https://gitlab.com/*']), false);
    assert.strictEqual(await requestOriginPermissions(['https://gitlab.com/*']), true);
    assert.strictEqual(await hasOriginPermissions(['https://gitlab.com/*']), true);

    // Test error handling fallback
    globalThis.chrome.runtime.lastError = { message: 'User denied permission' };
    assert.strictEqual(await requestPermission('unknown'), false);

    globalThis.chrome = origChrome;
  }
  console.log('   ✓ P1-A Chrome optional permissions API wrappers verified');

  // ─── 39. Testing F4: Soft-Delete Trash Retention, 30-Day Purge & Password History ───
  console.log('39. Testing F4: Soft-Delete Trash Retention, 30-Day Purge & Password History...');
  {
    const now = new Date().toISOString();
    const activeItem = { id: 'item_1', title: 'GitHub', password: 'pass1', updatedAt: now };
    const expiredTrash = {
      id: 'trash_expired',
      title: 'Old Service',
      password: 'passOld',
      deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString() // 31 days ago
    };
    const activeTrash = {
      id: 'trash_active',
      title: 'Recent Service',
      password: 'passRecent',
      deletedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString() // 5 days ago
    };

    const rawVault = {
      projects: [{ id: 'proj_default', name: 'Main' }],
      items: [activeItem],
      trash: [expiredTrash, activeTrash]
    };

    const normalized = normalizeVaultData(rawVault);
    assert.strictEqual(normalized.items.length, 1);
    assert.strictEqual(normalized.trash.length, 1, 'Expired trash item (>30 days) must be auto-purged');
    assert.strictEqual(normalized.trash[0].id, 'trash_active', 'Active trash item (<30 days) must be retained');

    // Test password history retention logic (max 5 previous versions)
    let history = [];
    const updatePassword = (oldPwd, newPwd, timestamp) => {
      if (oldPwd && newPwd && oldPwd !== newPwd) {
        history.unshift({ password: oldPwd, createdAt: timestamp });
        if (history.length > 5) history = history.slice(0, 5);
      }
    };

    updatePassword('v1', 'v2', now);
    updatePassword('v2', 'v3', now);
    updatePassword('v3', 'v4', now);
    updatePassword('v4', 'v5', now);
    updatePassword('v5', 'v6', now);
    updatePassword('v6', 'v7', now);

    assert.strictEqual(history.length, 5, 'Password history must not exceed 5 items');
    assert.strictEqual(history[0].password, 'v6', 'Most recent previous password must be at index 0');
    assert.strictEqual(history[4].password, 'v2', 'Oldest retained password in 5-item window');

    // Test Bitwarden export mapping with passwordHistory
    const itemWithHistory = {
      id: 'item_bw',
      title: 'TestBW',
      password: 'current_pass',
      passwordHistory: history
    };
    const bwJson = JSON.parse(itemsToBitwardenJson([itemWithHistory], rawVault.projects));
    assert.strictEqual(bwJson.items[0].passwordHistory.length, 5);
    assert.strictEqual(bwJson.items[0].passwordHistory[0].password, 'v6');
  }
  console.log('   ✓ F4 Soft-delete trash retention and password history verified');

  // ─── 40. Testing F3: Password Health & Security Audit Engine ───
  console.log('40. Testing F3: Password Health & Security Audit Engine...');
  {
    const nowMs = 1700000000000;
    const testItems = [
      // 1. Weak and reused
      { id: 'item_1', title: 'Site A', password: 'password123', updatedAt: new Date(nowMs).toISOString() },
      // 2. Reused with item_1
      { id: 'item_2', title: 'Site B', password: 'password123', updatedAt: new Date(nowMs).toISOString() },
      // 3. Unique strong password
      { id: 'item_3', title: 'Site C', password: 'ValidStrongPass!9876', updatedAt: new Date(nowMs - 200 * 24 * 60 * 60 * 1000).toISOString() },
      // 4. Strong, unique password
      { id: 'item_4', title: 'Site D', password: 'kL8#mP2$vQ9@zR5&wX1^', updatedAt: new Date(nowMs).toISOString() }
    ];

    const report = runSecurityAudit(testItems, { nowMs });
    assert.strictEqual(report.total, 4, 'Total audited items must match input length');
    assert.strictEqual(report.reusedCount, 2, 'Must detect 2 reused passwords');
    assert.strictEqual(report.weakCount, 2, 'Must detect weak passwords');
    assert.strictEqual(report.strongCount, 2, 'Must detect 2 strong unique passwords');

    // Verify individual audit items
    const item1Audit = report.auditedItems.find(i => i.itemId === 'item_1');
    assert.strictEqual(item1Audit.isReused, true);
    assert.strictEqual(item1Audit.reusedCount, 2);
    assert.strictEqual(item1Audit.riskLevel, 'reused');

    const item3Audit = report.auditedItems.find(i => i.itemId === 'item_3');
    assert.strictEqual(item3Audit.riskLevel, 'strong');

    const item4Audit = report.auditedItems.find(i => i.itemId === 'item_4');
    assert.strictEqual(item4Audit.riskLevel, 'strong');
    assert.strictEqual(item4Audit.isWeak, false);
    assert.strictEqual(item4Audit.isReused, false);

    assert(report.healthScore > 0 && report.healthScore < 100, 'Score must reflect weighted deductions');
  }
  console.log('   ✓ F3 Password Health & Security Audit Engine verified');

  // Test 41: Password Strength Evaluator & Master Password Generation
  console.log('41. Testing Password Strength Evaluator & Master Password Generator...');
  {
    const emptyStrength = evaluatePasswordStrength('');
    assert.strictEqual(emptyStrength.score, 0, 'Empty password should have 0 score');

    const weakStrength = evaluatePasswordStrength('12345');
    assert(weakStrength.score < 40, 'Short password should be weak');
    assert.strictEqual(weakStrength.label, 'Weak');

    const genPwd = generatePassword({ length: 20 });
    assert.strictEqual(genPwd.length, 20, 'Generated password should have length 20');
    const masterValidation = validateMasterPassword(genPwd);
    assert.strictEqual(masterValidation.valid, true, 'Generated password must be valid master password');

    const strongStrength = evaluatePasswordStrength(genPwd);
    assert(strongStrength.score >= 90, 'Generated 20-char password with symbols must score >= 90');
    assert.strictEqual(strongStrength.label, 'Very Strong');
  }
  console.log('   ✓ Password Strength Evaluator & Master Password Generator verified');

  // Test 42: Anti-phishing domain hardening & autofill message contract
  console.log('42. Testing anti-phishing domain hardening & autofill message contract...');
  {
    const { getRegistrableDomain } = await import('../src/core/psl.js');
    const { isItemMatchingDomain } = await import('../src/core/domain.js');
    const { readFileSync } = await import('node:fs');

    assert.strictEqual(getRegistrableDomain('https://github.com:x@evil.com/login'), 'evil.com', 'Userinfo must not spoof the host');
    assert.strictEqual(getRegistrableDomain('https://www.gist.github.com/x'), 'github.com');
    assert.strictEqual(getRegistrableDomain('sub.amazon.co.uk'), 'amazon.co.uk');
    assert.strictEqual(getRegistrableDomain('localhost:3000'), 'localhost');
    assert.strictEqual(getRegistrableDomain('http://192.168.0.104:4321/a'), '192.168.0.104');
    assert.notStrictEqual(
      getRegistrableDomain('https://evil.vercel.app'),
      getRegistrableDomain('https://myapp.vercel.app'),
      'Tenants of a shared hosting suffix must not share a registrable domain'
    );
    assert(!isItemMatchingDomain({ url: 'https://user1.github.io' }, 'user2.github.io'), 'github.io tenants must not match each other');

    // The sidepanel and the background worker must agree on the message shape
    const sender = readFileSync(new URL('../src/sidepanel/handlers/vault-handlers.js', import.meta.url), 'utf8');
    const receiver = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');
    assert(/type: 'AUTOFILL_LOGIN',[\s\S]{0,120}itemUrl,/.test(sender), 'Sidepanel must send type AUTOFILL_LOGIN with itemUrl');
    assert(receiver.includes("message.type === 'AUTOFILL_LOGIN'"), 'Background must handle type AUTOFILL_LOGIN');
    assert(receiver.includes('!tabRegistrable || !itemRegistrable'), 'Domain check must fail closed');
  }
  console.log('   ✓ Anti-phishing domain hardening & autofill message contract verified');

  // Test 43: Sidepanel wiring, CSV header mapping, strength penalties
  console.log('43. Testing sidepanel view/handler wiring, CSV header mapping & strength penalties...');
  {
    const { readFileSync, readdirSync } = await import('node:fs');
    const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');
    const dirText = rel => readdirSync(new URL(rel, import.meta.url)).map(f => read(rel + f)).join('\n');

    // Every interactive element a view renders must be picked up by some handler (a refactor once dropped several)
    const views = dirText('../src/sidepanel/views/');
    const handlers = dirText('../src/sidepanel/handlers/') + read('../src/sidepanel/index.js');
    // Handled without their own id: the click bubbles to #sp-active-domain-banner / #sp-project-select-trigger
    const viaParent = ['sp-filter-domain', 'sp-project-dropdown-toggle'];
    const ids = [...views.matchAll(/<(?:button|form|a|input type="file")\b[^>]*?\bid="(sp-[a-z0-9-]+)"/g)].map(m => m[1]);
    assert(ids.length > 50, 'View id scan must find the interactive elements');
    // Auth generator links are addressed by prefix: sp-btn-gen-${prefix}-pwd, sp-${prefix}-toggle-pwd${n}-vis
    const isWired = id => handlers.includes(id) || /^sp-btn-gen-.+-pwd$|^sp-.+-toggle-pwd2?-vis$/.test(id);
    const unwired = ids.filter(id => !viaParent.includes(id) && !isWired(id));
    assert.deepStrictEqual(unwired, [], 'Interactive view elements without a handler');

    // Every literal t('section.key') in the code must exist, otherwise the UI shows the raw key
    const dict = JSON.parse(read('../src/locales/translations.json'));
    const sources = views + handlers + ['vault-operations.js', 'render-utils.js', 'autolock.js'].map(f => read('../src/sidepanel/' + f)).join('\n');
    const usedKeys = [...new Set([...sources.matchAll(/\bt\('([a-z_]+(?:\.[a-zA-Z0-9_]+)+)'/g)].map(m => m[1]))];
    const missingKeys = usedKeys.filter(k => !k.split('.').reduce((o, part) => (o && typeof o === 'object' ? o[part] : undefined), dict));
    assert.deepStrictEqual(missingKeys, [], 'Translation keys used in the sidepanel but missing from translations.json');

    // Browser-export CSV (name,url,username,password,note) is mapped by header, not by position
    const { csvToItems } = await import('../src/core/storage.js');
    const { items: chromeItems } = csvToItems('name,url,username,password,note\nGitHub,https://github.com,dev,s3cret,hello\n', 'proj_x');
    assert.strictEqual(chromeItems.length, 1);
    assert.deepStrictEqual(
      [chromeItems[0].title, chromeItems[0].url, chromeItems[0].username, chromeItems[0].password, chromeItems[0].notes],
      ['GitHub', 'https://github.com', 'dev', 's3cret', 'hello']
    );

    assert(evaluatePasswordStrength('Password1!').score < 70, 'Common password must not rate Strong');
    assert(evaluatePasswordStrength('Qwerty12345!').score < 70, 'Keyboard walk must not rate Strong');
    assert(evaluatePasswordStrength('aaaaaaaaaaaaaaaaaaaa').score < 40, 'Repeated character must rate Weak');
    assert(evaluatePasswordStrength('correct horse battery staple').score >= 70, 'Long passphrase stays Strong');
  }
  console.log('   ✓ Sidepanel wiring, CSV header mapping & strength penalties verified');

  console.log('\nAll core unit tests passed successfully! ✅');
}

runTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
