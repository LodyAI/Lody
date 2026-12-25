#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TAB_PILL_STRIP_FILE = 'packages/components/src/components/shared/tab-pill-strip.tsx';
const SESSION_TAB_BAR_FILE = 'packages/components/src/components/sessions/session-tab-bar.tsx';
const ADAPTIVE_TAB_STRIP_FILE =
  'packages/components/src/components/sessions/adaptive-tab-strip.tsx';
const SIDE_PANEL_TAB_BAR_FILE =
  'packages/components/src/components/sessions/session-side-panel-tab-bar.tsx';
const SESSION_DETAIL_FILE = 'packages/components/src/components/sessions/session-detail.tsx';
const BOT_DETAIL_FILE = 'packages/components/src/components/bot/bot-detail.tsx';

const TRANSITION_PROPS = new Set([
  'transition',
  'transitionProperty',
  'transitionDuration',
  'transitionTimingFunction',
]);

function readSource(rootDir, relPath) {
  const fullPath = path.join(rootDir, relPath);
  if (!existsSync(fullPath)) return null;
  const text = readFileSync(fullPath, 'utf8');
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function getPropertyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function isStringValue(node, expected) {
  return (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === expected
  );
}

function isZeroDurationValue(node) {
  if (ts.isNumericLiteral(node) && Number(node.text) === 0) return true;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return /^0(?:m?s)?$/u.test(node.text.trim());
  }
  return false;
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/**
 * Extract all `const <varName> = stylex.create({ <key>: { ... } })` maps in a file.
 * Returns Map<varName, Map<styleKey, ts.ObjectLiteralExpression>>.
 */
function collectStylexObjects(sourceFile) {
  const result = new Map();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isPropertyAccessExpression(node.initializer.expression) &&
      ts.isIdentifier(node.initializer.expression.expression) &&
      node.initializer.expression.expression.text === 'stylex' &&
      node.initializer.expression.name.text === 'create' &&
      node.initializer.arguments.length >= 1 &&
      ts.isObjectLiteralExpression(node.initializer.arguments[0])
    ) {
      const styleMap = new Map();
      for (const prop of node.initializer.arguments[0].properties) {
        if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
          const key = getPropertyName(prop.name);
          if (key) styleMap.set(key, prop.initializer);
        }
      }
      result.set(node.name.text, styleMap);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}

function checkNoCssTransitionOnStyleObject(
  violations,
  sourceFile,
  relPath,
  label,
  obj,
  { requireExplicitNone = false } = {}
) {
  let hasExplicitNone = false;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyName(prop.name);
    if (!key || !TRANSITION_PROPS.has(key)) continue;

    if (key === 'transitionProperty') {
      if (isStringValue(prop.initializer, 'none')) {
        hasExplicitNone = true;
        continue;
      }
      violations.push(
        `${relPath}:${lineOf(sourceFile, prop)} ${label} must not animate via transitionProperty (only 'none' is allowed)`
      );
      continue;
    }

    if (key === 'transition') {
      if (isStringValue(prop.initializer, 'none')) {
        hasExplicitNone = true;
        continue;
      }
      violations.push(
        `${relPath}:${lineOf(sourceFile, prop)} ${label} must not declare CSS transition`
      );
      continue;
    }

    if (key === 'transitionDuration') {
      if (isZeroDurationValue(prop.initializer)) continue;
      violations.push(
        `${relPath}:${lineOf(sourceFile, prop)} ${label} must not declare non-zero transitionDuration`
      );
      continue;
    }

    violations.push(
      `${relPath}:${lineOf(sourceFile, prop)} ${label} must not declare ${key} on tab surface styles`
    );
  }

  if (requireExplicitNone && !hasExplicitNone) {
    violations.push(
      `${relPath}:${lineOf(sourceFile, obj)} ${label} must explicitly pin transitionProperty: 'none'`
    );
  }
}

function findJsxAttribute(attributes, name) {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop;
    }
  }
  return null;
}

function isStaticStringAttribute(attr) {
  if (!attr.initializer) return true;
  if (ts.isStringLiteral(attr.initializer)) return true;
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    return ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr);
  }
  return false;
}

function getJsxTagName(node) {
  if (ts.isIdentifier(node.tagName)) return node.tagName.text;
  return node.tagName.getText();
}

function collectRoleTabStyleReferences(sourceFile, styleMaps) {
  const refs = [];
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const roleAttr = findJsxAttribute(node.attributes, 'role');
      const isTab =
        roleAttr &&
        roleAttr.initializer &&
        ((ts.isStringLiteral(roleAttr.initializer) && roleAttr.initializer.text === 'tab') ||
          (ts.isJsxExpression(roleAttr.initializer) &&
            roleAttr.initializer.expression &&
            isStringValue(roleAttr.initializer.expression, 'tab')));
      if (isTab) {
        const walkAttrs = (sub) => {
          if (
            ts.isPropertyAccessExpression(sub) &&
            ts.isIdentifier(sub.expression) &&
            styleMaps.has(sub.expression.text)
          ) {
            const styleObj = styleMaps.get(sub.expression.text).get(sub.name.text);
            if (styleObj) {
              refs.push({
                label: `${sub.expression.text}.${sub.name.text}`,
                styleObj,
              });
            }
          }
          ts.forEachChild(sub, walkAttrs);
        };
        walkAttrs(node.attributes);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return refs;
}

function checkRequiredScopeKeyProp(violations, sourceFile, relPath, typeName) {
  let foundType = false;
  let hasRequiredScopeKey = false;
  const visit = (node) => {
    if (
      (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
      node.name.text === typeName
    ) {
      foundType = true;
      const scanMembers = (sub) => {
        if (ts.isPropertySignature(sub) && getPropertyName(sub.name) === 'scopeKey') {
          if (!sub.questionToken) {
            hasRequiredScopeKey = true;
          } else {
            violations.push(
              `${relPath}:${lineOf(sourceFile, sub)} ${typeName}.scopeKey must be required (not optional)`
            );
          }
        }
        ts.forEachChild(sub, scanMembers);
      };
      scanMembers(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (!foundType) {
    violations.push(`${relPath}: missing ${typeName} declaration`);
  } else if (!hasRequiredScopeKey) {
    violations.push(`${relPath}: ${typeName} must declare required scopeKey: string`);
  }
}

function checkInternalKeyedScopeRemount(violations, sourceFile, relPath, componentName) {
  let hasKeyedScope = false;
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const keyAttr = findJsxAttribute(node.attributes, 'key');
      if (
        keyAttr &&
        keyAttr.initializer &&
        ts.isJsxExpression(keyAttr.initializer) &&
        keyAttr.initializer.expression &&
        ts.isIdentifier(keyAttr.initializer.expression) &&
        keyAttr.initializer.expression.text === 'scopeKey'
      ) {
        hasKeyedScope = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (!hasKeyedScope) {
    violations.push(
      `${relPath}: ${componentName} must mount its stateful strip with key={scopeKey}`
    );
  }
}

function checkDynamicScopeKeyUsage(violations, sourceFile, relPath, tagName) {
  let found = false;
  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (getJsxTagName(node) === tagName) {
        found = true;
        const scopeKeyAttr = findJsxAttribute(node.attributes, 'scopeKey');
        if (!scopeKeyAttr) {
          violations.push(
            `${relPath}:${lineOf(sourceFile, node)} <${tagName}> must pass a dynamic scopeKey`
          );
        } else if (isStaticStringAttribute(scopeKeyAttr)) {
          violations.push(
            `${relPath}:${lineOf(sourceFile, scopeKeyAttr)} <${tagName}> scopeKey must be a dynamic entity id, not a static literal`
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!found) {
    violations.push(`${relPath}: expected <${tagName}> usage not found`);
  }
}

export function findSessionTabTransitionViolations(rootDir = repoRoot) {
  const violations = [];

  // 1. Shared tabPillStyles contract + TabPillStrip surface
  const tabPillStrip = readSource(rootDir, TAB_PILL_STRIP_FILE);
  if (!tabPillStrip) {
    violations.push(`${TAB_PILL_STRIP_FILE}: file not found`);
  } else {
    const maps = collectStylexObjects(tabPillStrip);
    const pillStyles = maps.get('tabPillStyles');
    if (!pillStyles) {
      violations.push(`${TAB_PILL_STRIP_FILE}: missing tabPillStyles stylex.create(...)`);
    } else {
      for (const variant of ['active', 'inactive', 'solo']) {
        const obj = pillStyles.get(variant);
        if (!obj) {
          violations.push(`${TAB_PILL_STRIP_FILE}: tabPillStyles.${variant} must be defined`);
        } else {
          checkNoCssTransitionOnStyleObject(
            violations,
            tabPillStrip,
            TAB_PILL_STRIP_FILE,
            `tabPillStyles.${variant}`,
            obj,
            { requireExplicitNone: true }
          );
        }
      }
    }
    const basePill = maps.get('styles')?.get('pill');
    if (basePill) {
      checkNoCssTransitionOnStyleObject(
        violations,
        tabPillStrip,
        TAB_PILL_STRIP_FILE,
        'styles.pill',
        basePill
      );
    }
    for (const ref of collectRoleTabStyleReferences(tabPillStrip, maps)) {
      if (ref.label.startsWith('tabPillStyles.') || ref.label === 'styles.pill') continue;
      checkNoCssTransitionOnStyleObject(
        violations,
        tabPillStrip,
        TAB_PILL_STRIP_FILE,
        ref.label,
        ref.styleObj
      );
    }
  }

  // 2. SessionTabBar: no tab surface transitions, dynamic scopeKey on AdaptiveTabStrip, keyed parent item
  const sessionTabBar = readSource(rootDir, SESSION_TAB_BAR_FILE);
  if (!sessionTabBar) {
    violations.push(`${SESSION_TAB_BAR_FILE}: file not found`);
  } else {
    const maps = collectStylexObjects(sessionTabBar);
    const seen = new Set();
    const tabStyle = maps.get('styles')?.get('tab');
    if (tabStyle) {
      seen.add('styles.tab');
      checkNoCssTransitionOnStyleObject(
        violations,
        sessionTabBar,
        SESSION_TAB_BAR_FILE,
        'styles.tab',
        tabStyle
      );
    }
    for (const ref of collectRoleTabStyleReferences(sessionTabBar, maps)) {
      if (seen.has(ref.label)) continue;
      seen.add(ref.label);
      checkNoCssTransitionOnStyleObject(
        violations,
        sessionTabBar,
        SESSION_TAB_BAR_FILE,
        ref.label,
        ref.styleObj
      );
    }
    checkDynamicScopeKeyUsage(violations, sessionTabBar, SESSION_TAB_BAR_FILE, 'AdaptiveTabStrip');

    // Every direct AdaptiveTabStripItem outside SortableDndWrapper must have an explicit dynamic key.
    const checkParentStripItems = (node, insideSortableWrapper) => {
      const nextInside =
        insideSortableWrapper ||
        (ts.isFunctionDeclaration(node) && node.name?.text === 'SortableDndWrapper');
      if (
        !nextInside &&
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        getJsxTagName(node) === 'AdaptiveTabStripItem'
      ) {
        const keyAttr = findJsxAttribute(node.attributes, 'key');
        if (!keyAttr || isStaticStringAttribute(keyAttr)) {
          violations.push(
            `${SESSION_TAB_BAR_FILE}:${lineOf(sourceFileOr(sessionTabBar), node)} <AdaptiveTabStripItem> must carry a dynamic key so tab DOM nodes are never reused across root sessions`
          );
        }
      }
      ts.forEachChild(node, (child) => checkParentStripItems(child, nextInside));
    };
    checkParentStripItems(sessionTabBar, false);
  }

  // 3. AdaptiveTabStrip: required scopeKey + internal key={scopeKey}
  const adaptiveTabStrip = readSource(rootDir, ADAPTIVE_TAB_STRIP_FILE);
  if (!adaptiveTabStrip) {
    violations.push(`${ADAPTIVE_TAB_STRIP_FILE}: file not found`);
  } else {
    checkRequiredScopeKeyProp(
      violations,
      adaptiveTabStrip,
      ADAPTIVE_TAB_STRIP_FILE,
      'AdaptiveTabStripProps'
    );
    checkInternalKeyedScopeRemount(
      violations,
      adaptiveTabStrip,
      ADAPTIVE_TAB_STRIP_FILE,
      'AdaptiveTabStrip'
    );
  }

  // 4. SessionSidePanelTabBar: no tab/group CSS transitions, required scopeKey + key={scopeKey}
  const sidePanelTabBar = readSource(rootDir, SIDE_PANEL_TAB_BAR_FILE);
  if (!sidePanelTabBar) {
    violations.push(`${SIDE_PANEL_TAB_BAR_FILE}: file not found`);
  } else {
    const maps = collectStylexObjects(sidePanelTabBar);
    const styleMap = maps.get('styles');
    if (styleMap) {
      for (const name of [
        'tab',
        'group',
        'groupMemberFocused',
        'groupMemberBackground',
        'groupMemberIdle',
      ]) {
        const obj = styleMap.get(name);
        if (!obj) continue;
        checkNoCssTransitionOnStyleObject(
          violations,
          sidePanelTabBar,
          SIDE_PANEL_TAB_BAR_FILE,
          `styles.${name}`,
          obj,
          { requireExplicitNone: name !== 'tab' }
        );
      }
    }
    const checked = new Set([
      'styles.tab',
      'styles.group',
      'styles.groupMemberFocused',
      'styles.groupMemberBackground',
      'styles.groupMemberIdle',
    ]);
    for (const ref of collectRoleTabStyleReferences(sidePanelTabBar, maps)) {
      if (checked.has(ref.label)) continue;
      checked.add(ref.label);
      checkNoCssTransitionOnStyleObject(
        violations,
        sidePanelTabBar,
        SIDE_PANEL_TAB_BAR_FILE,
        ref.label,
        ref.styleObj
      );
    }
    checkRequiredScopeKeyProp(
      violations,
      sidePanelTabBar,
      SIDE_PANEL_TAB_BAR_FILE,
      'SessionSidePanelTabBarProps'
    );
    checkInternalKeyedScopeRemount(
      violations,
      sidePanelTabBar,
      SIDE_PANEL_TAB_BAR_FILE,
      'SessionSidePanelTabBar'
    );
  }

  // 5. Production callers of SessionSidePanelTabBar must pass a dynamic scopeKey
  for (const callerPath of [SESSION_DETAIL_FILE, BOT_DETAIL_FILE]) {
    const source = readSource(rootDir, callerPath);
    if (!source) {
      violations.push(`${callerPath}: file not found`);
    } else {
      checkDynamicScopeKeyUsage(violations, source, callerPath, 'SessionSidePanelTabBar');
    }
  }

  return violations;
}

function sourceFileOr(sf) {
  return sf;
}

function main() {
  const violations = findSessionTabTransitionViolations(repoRoot);
  if (violations.length > 0) {
    console.error('Session tab transition boundary check failed:');
    for (const violation of violations) {
      console.error(`  ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log('Session tab transition boundary passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
