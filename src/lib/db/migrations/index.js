// Migration registry — append new entries when schema changes.
// Each migration: { version: number, name: string, up(db): void }
// Versions MUST be unique and monotonically increasing.
import m001 from "./001-initial.js";
import m002 from "./002-stepfun-cn-rename.js";
import m003 from "./003-encrypt-credentials.js";
import m004 from "./004-usage-apikey-digest.js";
import m005 from "./005-strip-mimo-main-card-session.js";
import m006 from "./006-mimo-desktop-session-active.js";
import m007 from "./007-combo-disabled-models.js";
import m008 from "./008-responses-store.js";
import m009 from "./009-delist-croli-connections.js";
import m010 from "./010-delist-zcode-connections.js";
import m011 from "./011-optimizer.js";
import m012 from "./012-optimizer-rules.js";
import m013 from "./013-optimizer-analysis-records.js";
import m014 from "./014-optimizer-rule-restore-baseline.js";
import m015 from "./015-drop-optimizer-rule-candidates.js";
import m016 from "./016-optimizer-analysis-attempts.js";
import m019 from "./019-cloud-backup.js";
import m020 from "./020-cloud-backup-multi-provider.js";

export const MIGRATIONS = [m001, m002, m003, m004, m005, m006, m007, m008, m009, m010, m011, m012, m013, m014, m015, m016, m019, m020].sort((a, b) => a.version - b.version);

export function latestVersion() {
  return MIGRATIONS.length ? MIGRATIONS[MIGRATIONS.length - 1].version : 0;
}
