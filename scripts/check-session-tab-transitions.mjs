#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
const COMPONENTS_SRC_DIR = 'packages/components/src';

const FORBIDDEN_SURFACE_TRANSITION_PROPERTIES = new Set([
  'all',
  'background',
  'background-color',
  'box-shadow',
  'color',
  'border',
  'border-color',
  'outline-color',
  'transform',
  'width',
  'fill',
  'stroke',
]);

const TAILWIND_TRANSITION_CLASS_RE =
  /(?:^|\s)(?:[a-z-]+:)*(?:transition(?:-(?:all|colors|shadow|transform|\[[^\]]+\]))?|duration-(?!0(?:\s|$))\d+)(?=\s|$)/u;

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

function getStaticString(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function isZeroDurationValue(node) {
  if (ts.isNumericLiteral(node) && Number(node.text) === 0) return true;
  const text = getStaticString(node);
  return text !== null && /^0(?:m?s)?$/u.test(text.trim());
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function unwrapParens(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
    current = current.expression;
  }
  return current;
}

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

function collectStyleVarAliases(sourceFile, styleMaps) {
  const aliases = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const refs = [];
      const scan = (sub) => {
        if (
          ts.isPropertyAccessExpression(sub) &&
          ts.isIdentifier(sub.expression) &&
          styleMaps.has(sub.expression.text)
        ) {
          const styleObj = styleMaps.get(sub.expression.text).get(sub.name.text);
          if (styleObj) refs.push({ label: `${sub.expression.text}.${sub.name.text}`, styleObj });
        }
        ts.forEachChild(sub, scan);
      };
      scan(node.initializer);
      if (refs.length > 0) aliases.set(node.name.text, refs);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return aliases;
}

function hasForbiddenTransitionProperty(valueText) {
  const tokens = valueText
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return tokens.some((token) => FORBIDDEN_SURFACE_TRANSITION_PROPERTIES.has(token));
}

function checkStyleObjectNoSurfaceTransition(
  violations,
  sourceFile,
  relPath,
  label,
  obj,
  { requireExplicitNone = false } = {}
) {
  let hasExplicitNone = false;
  let hasSafeOnlyTransitionProperty = false;
  let durationProp = null;

  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      violations.push(
        `${relPath}:${lineOf(sourceFile, prop)} ${label} must not spread dynamic style objects onto tab surfaces`
      );
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyName(prop.name);
    if (!key) continue;

    if (key === 'transitionProperty') {
      const str = getStaticString(prop.initializer);
      if (str === 'none') {
        hasExplicitNone = true;
      } else if (str !== null && !hasForbiddenTransitionProperty(str)) {
        hasSafeOnlyTransitionProperty = true;
      } else {
        violations.push(
          `${relPath}:${lineOf(sourceFile, prop)} ${label} must not transition surface/geometry properties (${str ?? prop.initializer.getText(sourceFile)})`
        );
      }
    } else if (key === 'transition') {
      const str = getStaticString(prop.initializer);
      if (str === 'none') {
        hasExplicitNone = true;
      } else {
        violations.push(
          `${relPath}:${lineOf(sourceFile, prop)} ${label} must not declare CSS transition shorthand`
        );
      }
    } else if (key === 'transitionDuration' && !isZeroDurationValue(prop.initializer)) {
      durationProp = prop;
    }
  }

  // Without an explicit non-surface transitionProperty, CSS defaults to `all`.
  if (durationProp && !hasExplicitNone && !hasSafeOnlyTransitionProperty) {
    violations.push(
      `${relPath}:${lineOf(sourceFile, durationProp)} ${label} declares non-zero transitionDuration without restricting transitionProperty off surface properties`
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

function getJsxTagName(node) {
  return ts.isIdentifier(node.tagName) ? node.tagName.text : node.tagName.getText();
}

function getJsxRoleValue(attributes) {
  const roleAttr = findJsxAttribute(attributes, 'role');
  if (!roleAttr?.initializer) return null;
  if (ts.isStringLiteral(roleAttr.initializer)) return roleAttr.initializer.text;
  if (ts.isJsxExpression(roleAttr.initializer) && roleAttr.initializer.expression) {
    return getStaticString(roleAttr.initializer.expression);
  }
  return null;
}

function checkTabAndGroupElements(violations, sourceFile, relPath, rolesToCheck) {
  const styleMaps = collectStylexObjects(sourceFile);
  const aliases = collectStyleVarAliases(sourceFile, styleMaps);
  const checkedLabels = new Set();
  let matchedRoleCount = 0;

  const visit = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const role = getJsxRoleValue(node.attributes);
      if (role && rolesToCheck.has(role)) {
        matchedRoleCount += 1;

        // 1. Check Tailwind transition utility classes in className literals.
        const classNameAttr = findJsxAttribute(node.attributes, 'className');
        if (classNameAttr?.initializer) {
          const scanStrings = (sub) => {
            const text = getStaticString(sub);
            if (text && TAILWIND_TRANSITION_CLASS_RE.test(text)) {
              violations.push(
                `${relPath}:${lineOf(sourceFile, sub)} [role="${role}"] className must not include CSS transition utility classes`
              );
            }
            ts.forEachChild(sub, scanStrings);
          };
          scanStrings(classNameAttr.initializer);
        }

        // 2. Check every StyleX style object referenced directly or via local alias.
        const scanStyleRefs = (sub) => {
          if (
            ts.isPropertyAccessExpression(sub) &&
            ts.isIdentifier(sub.expression) &&
            styleMaps.has(sub.expression.text)
          ) {
            const label = `${sub.expression.text}.${sub.name.text}`;
            const styleObj = styleMaps.get(sub.expression.text).get(sub.name.text);
            if (styleObj && !checkedLabels.has(label)) {
              checkedLabels.add(label);
              checkStyleObjectNoSurfaceTransition(violations, sourceFile, relPath, label, styleObj);
            }
          } else if (ts.isIdentifier(sub) && aliases.has(sub.text)) {
            for (const ref of aliases.get(sub.text)) {
              if (!checkedLabels.has(ref.label)) {
                checkedLabels.add(ref.label);
                checkStyleObjectNoSurfaceTransition(
                  violations,
                  sourceFile,
                  relPath,
                  ref.label,
                  ref.styleObj
                );
              }
            }
          }
          ts.forEachChild(sub, scanStyleRefs);
        };
        scanStyleRefs(node.attributes);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (matchedRoleCount === 0) {
    violations.push(
      `${relPath}: expected at least one JSX element with role in [${[...rolesToCheck].join(', ')}]`
    );
  }
}

function checkComponentKeyedByScopeKey(violations, sourceFile, relPath, componentName) {
  let foundComponent = false;
  let hasKeyedScope = false;

  const scanBodyForScopeKey = (body) => {
    const walk = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const keyAttr = findJsxAttribute(node.attributes, 'key');
        if (
          keyAttr?.initializer &&
          ts.isJsxExpression(keyAttr.initializer) &&
          keyAttr.initializer.expression &&
          ts.isIdentifier(keyAttr.initializer.expression) &&
          keyAttr.initializer.expression.text === 'scopeKey'
        ) {
          hasKeyedScope = true;
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(body);
  };

  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === componentName && node.body) {
      foundComponent = true;
      scanBodyForScopeKey(node.body);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === componentName &&
      node.initializer
    ) {
      foundComponent = true;
      scanBodyForScopeKey(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (!foundComponent) {
    violations.push(`${relPath}: missing ${componentName} component definition`);
  } else if (!hasKeyedScope) {
    violations.push(
      `${relPath}: ${componentName} must mount its stateful strip with key={scopeKey}`
    );
  }
}

function collectStaticStringConsts(sourceFile) {
  const staticNames = new Set();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const expr = unwrapParens(node.initializer);
      if (getStaticString(expr) !== null) {
        staticNames.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return staticNames;
}

function isStaticScopeKeyAttr(attr, staticConsts) {
  if (!attr.initializer) return true;
  if (ts.isStringLiteral(attr.initializer)) return true;
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapParens(attr.initializer.expression);
    if (getStaticString(expr) !== null) return true;
    if (ts.isIdentifier(expr) && staticConsts.has(expr.text)) return true;
  }
  return false;
}

function listProductionComponentFiles(rootDir) {
  const startDir = path.join(rootDir, COMPONENTS_SRC_DIR);
  if (!existsSync(startDir)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replaceAll(path.sep, '/');
      if (entry.isDirectory()) {
        if (
          rel === 'packages/components/src/stories' ||
          rel === 'packages/components/src/components/onboarding/tour'
        ) {
          continue;
        }
        walk(full);
      } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
        files.push(rel);
      }
    }
  };
  walk(startDir);
  return files;
}

export function findSessionTabTransitionViolations(rootDir = repoRoot) {
  const violations = [];

  // 1. Shared tabPillStyles contract + TabPillStrip
  const tabPillStrip = readSource(rootDir, TAB_PILL_STRIP_FILE);
  if (!tabPillStrip) {
    violations.push(`${TAB_PILL_STRIP_FILE}: file not found`);
  } else {
    const pillStyles = collectStylexObjects(tabPillStrip).get('tabPillStyles');
    if (!pillStyles) {
      violations.push(`${TAB_PILL_STRIP_FILE}: missing tabPillStyles stylex.create(...)`);
    } else {
      for (const variant of ['active', 'inactive', 'solo']) {
        const obj = pillStyles.get(variant);
        if (!obj) {
          violations.push(`${TAB_PILL_STRIP_FILE}: tabPillStyles.${variant} must be defined`);
        } else {
          checkStyleObjectNoSurfaceTransition(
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
    checkTabAndGroupElements(violations, tabPillStrip, TAB_PILL_STRIP_FILE, new Set(['tab']));
  }

  // 2. SessionTabBar & SessionSidePanelTabBar: no surface transitions on [role="tab"] / [role="group"]
  const sessionTabBar = readSource(rootDir, SESSION_TAB_BAR_FILE);
  if (!sessionTabBar) {
    violations.push(`${SESSION_TAB_BAR_FILE}: file not found`);
  } else {
    checkTabAndGroupElements(violations, sessionTabBar, SESSION_TAB_BAR_FILE, new Set(['tab']));
  }

  const sidePanelTabBar = readSource(rootDir, SIDE_PANEL_TAB_BAR_FILE);
  if (!sidePanelTabBar) {
    violations.push(`${SIDE_PANEL_TAB_BAR_FILE}: file not found`);
  } else {
    checkTabAndGroupElements(
      violations,
      sidePanelTabBar,
      SIDE_PANEL_TAB_BAR_FILE,
      new Set(['tab', 'group'])
    );
    checkComponentKeyedByScopeKey(
      violations,
      sidePanelTabBar,
      SIDE_PANEL_TAB_BAR_FILE,
      'SessionSidePanelTabBar'
    );
  }

  // 3. AdaptiveTabStrip must preserve its internal key={scopeKey} boundary
  const adaptiveTabStrip = readSource(rootDir, ADAPTIVE_TAB_STRIP_FILE);
  if (!adaptiveTabStrip) {
    violations.push(`${ADAPTIVE_TAB_STRIP_FILE}: file not found`);
  } else {
    checkComponentKeyedByScopeKey(
      violations,
      adaptiveTabStrip,
      ADAPTIVE_TAB_STRIP_FILE,
      'AdaptiveTabStrip'
    );
  }

  // 4. Every production caller of AdaptiveTabStrip / SessionSidePanelTabBar must pass a dynamic scopeKey
  const guardedTags = new Set(['AdaptiveTabStrip', 'SessionSidePanelTabBar']);
  const seenTags = new Set();
  for (const relPath of listProductionComponentFiles(rootDir)) {
    const fullPath = path.join(rootDir, relPath);
    const text = readFileSync(fullPath, 'utf8');
    if (!text.includes('<AdaptiveTabStrip') && !text.includes('<SessionSidePanelTabBar')) continue;
    const source = ts.createSourceFile(
      relPath,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const staticConsts = collectStaticStringConsts(source);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = getJsxTagName(node);
        if (guardedTags.has(tag)) {
          seenTags.add(tag);
          const attr = findJsxAttribute(node.attributes, 'scopeKey');
          if (!attr) {
            violations.push(
              `${relPath}:${lineOf(source, node)} <${tag}> must pass a dynamic scopeKey`
            );
          } else if (isStaticScopeKeyAttr(attr, staticConsts)) {
            violations.push(
              `${relPath}:${lineOf(source, attr)} <${tag}> scopeKey must be a dynamic entity id, not a static string`
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const tag of guardedTags) {
    if (!seenTags.has(tag)) {
      violations.push(
        `expected at least one production <${tag}> call site under ${COMPONENTS_SRC_DIR}`
      );
    }
  }

  return violations;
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
