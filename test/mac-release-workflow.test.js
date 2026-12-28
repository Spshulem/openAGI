import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = fs.readFileSync(
  path.join(REPO, ".github/workflows/release-mac.yml"),
  "utf8"
);

test("manual Mac workflow produces a notarized artifact without publishing a release unless publish_release is set on a tag", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /publish_release:/);
  assert.match(
    workflow,
    /PUBLISH_RELEASE.*==.*"true"/,
    "manual dispatches must remain non-publishing unless publish_release=true"
  );
  assert.match(
    workflow,
    /GITHUB_REF_TYPE.*!=.*"tag"/,
    "publish_release=true must reject non-tag refs"
  );
  assert.match(workflow, /PUBLISH="false"/);
  assert.match(workflow, /DMG="0"/);
  assert.match(workflow, /xcrun stapler validate build\/OpenAGI\.app/);
  assert.match(workflow, /spctl --assess --type execute/);
  assert.match(workflow, /uses: actions\/upload-artifact@v4/);

  const publishGuards = workflow.match(/if: steps\.ver\.outputs\.publish == 'true'/g) || [];
  assert.equal(
    publishGuards.length,
    2,
    "both appcast generation and GitHub Release upload must remain publish-gated"
  );
});

test("the build script notarizes an accepted container and staples the app", () => {
  const buildScript = fs.readFileSync(
    path.join(REPO, "scripts/build-mac-app.sh"),
    "utf8"
  );

  assert.match(buildScript, /OpenAGI-\$\{VERSION\}-notarization\.zip/);
  assert.match(buildScript, /ditto -c -k --sequesterRsrc --keepParent/);
  assert.match(buildScript, /xcrun stapler staple "\$\{APP\}"/);
  assert.match(buildScript, /xcrun stapler validate "\$\{APP\}"/);
  assert.match(buildScript, /spctl --assess --type execute --verbose=4 "\$\{APP\}"/);
  assert.match(buildScript, /xcrun stapler staple "\$\{DMG_PATH\}"/);
  assert.match(buildScript, /spctl --assess --type install --verbose=4 "\$\{DMG_PATH\}"/);
  assert.match(buildScript, /AC_KEYCHAIN_PROFILE/);
  assert.match(buildScript, /-n "\$\{AC_PASSWORD:-\}"/);
  assert.match(buildScript, /has_framework_rpath/);
  assert.match(buildScript, /@executable_path\/\.\.\/Frameworks/);
  assert.match(buildScript, /missing the bundled-framework rpath/);
  assert.doesNotMatch(
    buildScript,
    /install_name_tool -add_rpath[^\n]*\n[^\n]*2>\/dev\/null \|\| true/,
    "a launch-critical rpath failure must not be suppressed"
  );
});
