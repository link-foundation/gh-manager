import { classicFields, verificationError } from './history.js';

export function literal(pattern) {
  return (
    typeof pattern === 'string' &&
    pattern.length > 0 &&
    !/[?*[\\]/.test(pattern)
  );
}

function unknown() {
  throw verificationError(
    'Unknown classic protection: inconsistent default branch and rule inventory.'
  );
}

const fields = classicFields.split(' ');

export function validClassic(rule) {
  return (
    typeof rule?.id === 'string' &&
    rule.id.length > 0 &&
    typeof rule.pattern === 'string' &&
    rule.pattern.length > 0 &&
    fields.slice(2).every((key) => typeof rule[key] === 'boolean')
  );
}

function matches(rule, name) {
  const refs = rule.matchingRefs;
  if (
    !validClassic(rule) ||
    !Number.isSafeInteger(refs?.totalCount) ||
    refs.totalCount < 0 ||
    !Array.isArray(refs.nodes) ||
    refs.nodes.length !== Math.min(1, refs.totalCount) ||
    refs.nodes.some((node) => typeof node?.name !== 'string' || !node.name)
  ) {
    unknown();
  }
  const first = refs.nodes[0]?.name;
  if (
    literal(rule.pattern) &&
    (refs.totalCount > 1 ||
      (first && first !== rule.pattern) ||
      (rule.pattern === name && !first))
  ) {
    unknown();
  }
  return first === name;
}

// An exact name outranks wildcards. Among overlapping wildcards use GitHub's
// selected ID, never the order of nodes returned by pagination.
export function checkEffective(ref, rules) {
  const effective = ref.branchProtectionRule;
  const matching = rules.filter((rule) => matches(rule, ref.name));
  const exact = matching.filter((rule) => rule.pattern === ref.name);
  if (effective === null) {
    if (
      matching.length ||
      rules.some((rule) => rule.matchingRefs.totalCount > 1)
    ) {
      unknown();
    }
    return;
  }
  if (!validClassic(effective)) {
    unknown();
  }
  const selected = rules.find((rule) => rule.id === effective.id);
  if (
    !selected ||
    (exact.length && !exact.includes(selected)) ||
    (!matching.includes(selected) && selected.matchingRefs.totalCount <= 1) ||
    fields.some((key) => selected[key] !== effective[key])
  ) {
    unknown();
  }
}
