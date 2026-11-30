import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isProductionGem, productionGemNames } from '../dist/gemfile.js';
import { isProductionDependency } from '../dist/dependency.js';
import { getOctokit } from '../dist/github.js';
import { gemfileTokens } from '../dist/gemfile-tokens.js';
import { initMockOctokit } from './helpers/github.mjs';

initMockOctokit('test-token');

test('tokenizes consecutive bare puts regexp arguments', () => {
  const count = 2000;
  const tokens = gemfileTokens('puts /pattern/\n'.repeat(count));
  assert.equal(tokens.length, count * 4);
  assert.equal(tokens.filter((token) => token === '/…/').length, count);
});

for (const assignment of ['puts = 8', 'puts=(8)', 'puts, other = 8, 1', 'puts \\\n = 8']) {
  test('uses division after ' + JSON.stringify(assignment), () => {
    const tokens = gemfileTokens('puts /before/\n' + assignment + '\nputs /2 / 2\n');
    assert.deepEqual(tokens.slice(0, 4), ['puts', ' ', '/…/', '\n']);
    assert.deepEqual(tokens.slice(-9), ['puts', ' ', '/', '2', ' ', '/', ' ', '2', '\n']);
  });
}

const cases = [
  ['ungrouped dependency', "gem 'rake'", true],
  ['double-quoted dependency', '  gem "rake", "~> 13.0"', true],
  ['inline development', "gem 'rake', group: :development", false],
  ['inline test', "gem 'rake', group: :test", false],
  ['inline production', "gem 'rake', group: :production", true],
  ['inline group array', "gem 'rake', groups: [:development, :test]", false],
  ['multiline group array', "gem 'rake', groups: [\n  :development,\n  :test\n]", false],
  ['production group array', "gem 'rake', groups: [:production, :default]", true],
  ['inline string group', "gem 'rake', group: 'test'", false],
  ['legacy hash group', "gem 'rake', :group => :test", false],
  ['literal backslash in option', "gem 'rake', require: 'path\\\\rake'", true],
  ['continued package name', "gem \\\n  'rake', '~> 13.0'", true],
  ['continued development option', "gem 'rake', \\\n  group: :development", false],
  ['continued test option with CRLF', "gem 'rake', \\\r\n  group: :test", false],
  ['multiple explicit continuations', "gem \\\n  'rake', \\\n  group: :development", false],
  ['multiline options', "gem 'rake',\n  group: :development", false],
  ['parenthesized declaration', 'gem("rake", group: :test)', false],
  ['development block', "group :development do\n  gem 'rake'\nend", false],
  ['test block', "group :test do\n  gem 'rake'\nend", false],
  ['combined block', "group :development, :test do\n  gem 'rake'\nend", false],
  ['production block', "group :production do\n  gem 'rake'\nend", true],
  ['single-line test block', "group :test do gem 'rake' end", false],
  ['single-line production block', "group :production do gem 'rake' end", true],
  ['production brace block', "group(:production) { gem 'rake' }", true],
  ['source brace block', "source('https://rubygems.org') { gem 'rake' }", true],
  ['development brace block', "group(:development) { gem 'rake' }", false],
  ['test brace block', "group(:test) { gem 'rake' }", false],
  ['combined brace block', "group(:development, :test) { gem 'rake' }", false],
  ['multiline brace block', "group(:production) {\n  gem 'other'\n  gem 'rake'\n}", true],
  ['semicolon brace declarations', "group(:production) { gem 'other'; gem 'rake' }", true],
  ['nested brace groups', "group(:test) { group(:production) { gem 'rake' } }", true],
  ['brace source in excluded group', "group(:test) { source('https://rubygems.org') { gem 'rake' } }", false],
  ['brace inside excluded do block', "group :test do\n  source('https://rubygems.org') { gem 'other' }\n  gem 'rake'\nend", false],
  ['do inside excluded brace block', "group(:test) { source 'https://rubygems.org' do\n  gem 'other'\nend\ngem 'rake' }", false],
  ['after excluded brace block', "group(:test) { gem 'other' }; gem 'rake'", true],
  ['production inline in test brace block', "group(:test) { gem 'rake', group: :production }", true],
  ['inline exclusion in brace block', "group(:production) { gem 'rake', group: :test }", true],
  ['hash options in brace block', "group(:production) { gem 'rake', { group: :test } }", true],
  ['hash options before production declaration', "gem 'other', { group: :test }; gem 'rake'", true],
  ['brace characters in strings', "source('https://example.com/{gems}') { gem 'rake' }", true],
  ['similar group name', "group :development_tools do\n  gem 'rake'\nend", true],
  ['production inline in test block', "group :test do\n  gem 'rake', group: :production\nend", true],
  ['test inline in production block', "group :production do\n  gem 'rake', group: :test\nend", true],
  ['nested groups', "group :test do\n  group :production do\n    gem 'rake'\n  end\nend", true],
  ['nested source', "group :test do\n  source 'https://example.com' do\n    gem 'other'\n  end\n  gem 'rake'\nend", false],
  ['nested conditional', "group :test do\n  if RUBY_ENGINE == 'ruby'\n    gem 'other'\n  end\n  gem 'rake'\nend", false],
  ['inline if body', "if true then gem 'rake' end", true],
  ['inline unless body', "unless false then gem 'rake' end", true],
  ['inline assigned conditional body', "enabled = if true then gem 'rake' end", true],
  ['inline elsif body', "if false then nil elsif true then gem 'rake' end", true],
  ['inline else body', "if false then nil else gem 'rake' end", true],
  ['inline case branch', "case mode; when :production then gem 'rake' end", true],
  ['inline conditional inside test group', "group :test do if true then gem 'rake' end end", false],
  ['inline conditional before end of test group', "group :test do if true then gem 'other' end end; gem 'rake'", true],
  ['conditional with a method named then', "if receiver.then(true) then gem 'rake' end", true],
  ['after excluded block', "group :test do\n  gem 'other'\nend\ngem 'rake'", true],
  ['multiple declarations', "gem 'rake', group: :test\ngem 'rake', group: :production", true],
  ['unrelated group', "gem 'other', group: :test\ngem 'rake'", true],
  ['commented declaration', "# gem 'rake'", false],
  ['block-commented declaration with an active test declaration', "=begin\ngem 'rake'\n=end\ngroup :test do\n  gem 'rake'\nend", false],
  ['production declaration after a tagged block comment', "=begin disabled\r\n=endless\r\ngem(\r\n=end disabled\r\ngem 'rake'", true],
  ['block markers inside a multiline string', "description = 'first line\n=begin\nlast line'\ngem 'rake'", true],
  ['commented group', "gem 'rake' # group: :test", true],
  ['group name in string option', "gem 'rake', require: ':test'", true],
  ['exact package name', "gem 'rake-extra'", false],
  ['missing dependency', '', false],
];

[':production', ':default', ':development_tools', "'production'", '"production"'].forEach((group) => {
  [':test', ':development', ':development, :test'].forEach((excluded) => {
    [`${group}, ${excluded}`, `${excluded}, ${group}`].forEach((groups) => {
      cases.push(
        [`shared block ${groups}`, `group ${groups} do\n  gem 'rake'\nend`, true],
        [`shared brace block ${groups}`, `group(${groups}) { gem 'rake' }`, true],
        [`shared inline groups ${groups}`, `gem 'rake', groups: [${groups}]`, true],
        [`shared legacy groups ${groups}`, `gem 'rake', :groups => [${groups}]`, true],
      );
    });
  });
});

cases.forEach(([name, gemfile, expected]) => {
  test(name, async (t) => {
    t.mock.method(getOctokit().repos, 'getContent', async ({ path }) => ({
      data: path === '' ? [{ name: 'Gemfile' }] : gemfile,
    }));
    assert.equal(await isProductionDependency('owner', 'repo', 'rake', 'ruby'), expected);
  });
});

test('gemspec runtime dependencies take precedence over Gemfile groups', async (t) => {
  t.mock.method(getOctokit().repos, 'getContent', async ({ path }) => ({
    data: path === '' ? [{ name: 'example.gemspec' }, { name: 'Gemfile' }]
      : path.endsWith('.gemspec') ? "spec.add_dependency 'rake'" : "gem 'rake', group: :test",
  }));
  assert.equal(await isProductionDependency('owner', 'repo', 'rake', 'ruby'), true);
});

test('ignores bare dependency names in Gemfile declarations', () => {
  const gemfile = "rack = 'puma'\ngem rack\ngem(rack)";
  assert.equal(isProductionGem(gemfile, 'rack'), false);
  assert.equal(isProductionGem(gemfile, 'puma'), false);
});

test('preserves test group scope across an assigned case expression', () => {
  const gemfile = `group :test do
  mode = case ENV['MODE']
  when 'local' then :local
  else :ci
  end
  gem 'rack'
end
gem 'rake'`;

  assert.deepEqual(productionGemNames(gemfile), new Set(['rake']));
});

[
  ['assigned begin', 'enabled = begin\n    true\n  end'],
  ['assigned begin with rescue', 'enabled = begin\n    true\n  rescue StandardError\n    false\n  end'],
  ['assigned if', 'enabled = if true\n    true\n  end'],
  ['assigned unless', 'enabled = unless false\n    true\n  end'],
  ['assigned if on the next line', 'enabled =\n    if true\n      true\n    end'],
  ['assigned if inside parentheses', '(enabled = if true\n    true\n  end)'],
  ['postfix if', 'enabled = true if true'],
  ['postfix unless', 'enabled = true unless false'],
  ['assigned if with a postfix if on its end', 'enabled = if true\n    true\n  end if true'],
  ['assigned unless with a postfix unless on its end', 'enabled = unless false\n    true\n  end unless false'],
].forEach(([description, conditional]) => {
  test(`preserves test group boundaries with ${description}`, () => {
    const gemfile = `group :test do
  ${conditional}
  gem 'rack'
end
gem 'puma'`;

    assert.deepEqual(productionGemNames(gemfile), new Set(['puma']));
  });
});

[
  ['percent string', "disabled = %q|enabled = if|"],
  ['percent string with parentheses delimiters', "disabled = %Q(enabled = unless)"],
  ['percent word array', "disabled = %w[enabled = if]"],
].forEach(([description, literal]) => {
  test(`does not treat '=' and 'if'/'unless' inside a ${description} as an assigned conditional`, () => {
    const gemfile = `group :test do
  ${literal}
  gem 'rack'
end
gem 'puma'`;

    assert.deepEqual(productionGemNames(gemfile), new Set(['puma']));
  });
});

[
  ['a bare puts regexp without a closing slash', 'puts /pattern'],
  ['a percent regexp without a closing delimiter', 'pattern = %r{#{scheme}'],
  ['a percent regexp with an unfinished interpolation', 'pattern = %r{#{scheme'],
].forEach(([description, literal]) => {
  test(`preserves earlier dependency classifications before ${description}`, () => {
    const gemfile = `gem 'puma'
group :test do
  gem 'rack'
end
${literal}`;

    assert.deepEqual(productionGemNames(gemfile), new Set(['puma']));
  });
});

test('tracks excluded and shared groups through deeply nested scopes', () => {
  const depth = 4_096;
  const names = productionGemNames([
    'group :development do\n'.repeat(depth),
    'group :test do\n'.repeat(depth),
    "gem 'exclusively_test'",
    'end\n'.repeat(depth),
    'end\n'.repeat(depth),
    'group :test do\n'.repeat(depth),
    'group :production do\n'.repeat(depth),
    "gem 'shared'",
    'group :development do',
    "gem 'shared_with_development'",
    'end',
    "gem 'after_development'",
    'end\n'.repeat(depth),
    "gem 'after_production'",
    'end\n'.repeat(depth),
    "gem 'ungrouped'",
  ].join('\n'));

  for (const pkg of ['shared', 'shared_with_development', 'after_development', 'ungrouped']) {
    assert.equal(names.has(pkg), true, pkg);
  }
  for (const pkg of ['exclusively_test', 'after_production', 'missing']) {
    assert.equal(names.has(pkg), false, pkg);
  }
});

["'", '"'].forEach((quote) => {
  test(`preserves backslash-newline inside ${quote} strings`, () => {
    const name = "ra\\\n#ke";
    assert.equal(isProductionGem(`gem ${quote}${name}${quote}`, name), true);
    assert.equal(isProductionGem(`gem ${quote}${name}${quote}`, 'rake'), false);
  });
});

['<<TEXT', '<<-TEXT', '<<~TEXT', "<<'TEXT'", '<<-"TEXT"', '<<~`TEXT`'].forEach((opener) => {
  const terminator = /^<<[-~]/.test(opener) ? '  TEXT' : 'TEXT';
  const heredoc = `message = ${opener}\ngem 'rake'\nend\n} do\n# "unmatched quote\ngroup :test do\n${terminator}`;

  test(`ignores declarations and block tokens inside ${opener}`, () => {
    assert.equal(isProductionGem(`${heredoc}\ngroup :development do\n  gem 'rake'\nend`, 'rake'), false);
    assert.equal(isProductionGem(`group :test do\n${heredoc}\ngem 'rake'\nend`, 'rake'), false);
    assert.equal(isProductionGem(`${heredoc}\ngem 'rake'`, 'rake'), true);
    assert.equal(isProductionGem(`group :test do\n${heredoc}\nend\ngem 'rake'`, 'rake'), true);
  });
});

test('ignores multiple heredocs in opening order while preserving header declarations', () => {
  const gemfile = `messages = [<<FIRST, <<~'SECOND']; gem 'rake', group: :test
end
FIRST
gem 'rake'
  SECOND
`;
  assert.equal(isProductionGem(gemfile, 'rake'), false);
  assert.equal(isProductionGem(gemfile.replace('group: :test', 'group: :production'), 'rake'), true);
});

test('requires an exact unindented terminator for plain heredocs', () => {
  const gemfile = "message = <<TEXT\n  TEXT\ngem 'rake'\nTEXT extra\ngem 'rake'\nTEXT\n";
  assert.equal(isProductionGem(gemfile, 'rake'), false);
  assert.equal(isProductionGem(`${gemfile}gem 'rake'`, 'rake'), true);
});

test('preserves heredoc boundaries with CRLF and comment characters in quoted delimiters', () => {
  const gemfile = "message = <<~'TEXT#END' # comment\r\ngem 'rake'\r\n  TEXT#END\r\n";
  assert.equal(isProductionGem(gemfile, 'rake'), false);
  assert.equal(isProductionGem(`${gemfile}gem 'rake'`, 'rake'), true);
});

test('ignores heredoc openers in strings and comments', () => {
  const gemfile = "message = '<<TEXT' # <<OTHER\ngem 'rake'";
  assert.equal(isProductionGem(gemfile, 'rake'), true);
});

[':test', ':development', ':development, :test'].forEach((group) => {
  ['def test_helper\n  true\nend',
    'def test_helper = true',
    'def self.test_helper = true',
    'def test_helper(value = true) = value',
    'def test_helper = (true)',
    'def test_helper(value = true)\n  value\nend',
    'def test_helper() end',
    'def test_helper value = true\n  value\nend',
    'def test_helper=(value)\n  @value = value\nend',
    'def self.test_helper=(value)\n  @value = value\nend',
    'def test_helper\n  def nested_helper\n    true\n  end\nend',
    'def self.test_helper; true; end'].forEach((definition) => {
    const gemfile = `group ${group} do
${definition}
  gem 'rspec'
end
gem 'rack'`;

    test(`preserves ${group} scope across ${definition}`, async (t) => {
      t.mock.method(getOctokit().repos, 'getContent', async ({ path }) => ({
        data: path === '' ? [{ name: 'Gemfile' }] : gemfile,
      }));
      assert.equal(isProductionGem(gemfile, 'rspec'), false);
      assert.equal(isProductionGem(gemfile, 'rack'), true);
      assert.equal(await isProductionDependency('owner', 'repo', 'rspec', 'ruby'), false);
      assert.equal(await isProductionDependency('owner', 'repo', 'rack', 'ruby'), true);
    });
  });
});

const namespaceDefinitions = [
  'class TestHelper\nend',
  'module TestHelpers\n  class TestHelper < Object\n  end\nend',
  'result = class TestHelper; end',
  'result = module TestHelpers; end',
  'result ||= class TestHelper\n  end',
  'result &&= module TestHelpers; end',
  'class <<self; end',
  'class << self; end',
  'result = class <<self; end',
  'result ||= class <<self; end',
  'class <<self\n=begin\nend\ngem "ignored"\n=end\nend',
  'consume(result = class TestHelper; end)',
];

[':test', ':development', ':development, :test'].forEach((group) => {
  namespaceDefinitions.forEach((definition) => {
    test(`preserves ${group} scope across ${definition}`, () => {
      const gemfile = `group ${group} do
${definition}
  gem 'rspec'
end
gem 'rack'`;

      assert.equal(isProductionGem(gemfile, 'rspec'), false);
      assert.equal(isProductionGem(gemfile, 'rack'), true);
      assert.equal(isProductionGem(gemfile, 'ignored'), false);
    });
  });
});

test('recognizes a heredoc argument after a method named class', () => {
  const gemfile = "receiver.class <<TEXT\ngem 'rspec'\nTEXT\ngem 'rack'";
  assert.equal(isProductionGem(gemfile, 'rspec'), false);
  assert.equal(isProductionGem(gemfile, 'rack'), true);
});

['then', 'else', 'and', 'or'].forEach((method) => {
  test(`treats a slash after receiver.${method} as division`, () => {
    const gemfile = `group :test do
  ratio = receiver.${method} / 2
  gem 'rspec'
end
gem 'rack'
ratio = 8 / 2`;

    assert.equal(isProductionGem(gemfile, 'rspec'), false);
    assert.equal(isProductionGem(gemfile, 'rack'), true);
  });
});

test('keeps scope keywords inside regexps out of the group stack', () => {
  const bodies = [
    `if enabled then /prefix
class TestHelper
gem 'ignored'
suffix/x
end`,
    `if enabled
  true
else /prefix
class TestHelper
gem 'ignored'
suffix/x
end`,
    `if enabled
  true
else %r{prefix
module TestHelpers
gem 'ignored'
suffix}x
end`,
    `case mode
when :test then %r{prefix
module TestHelpers
gem 'ignored'
suffix}x
end`,
    `predicate = not /prefix
class TestHelper
gem 'ignored'
suffix/x`,
    `predicate = not %r{prefix
module TestHelpers
gem 'ignored'
suffix}x`,
    `return /prefix
class TestHelper
gem 'ignored'
suffix/x`,
    `pattern = flag && /prefix
class TestHelper
gem 'ignored'
suffix/x`,
    `pattern = flag || %r{prefix
class TestHelper
gem 'ignored'
suffix}x`,
    `flag and /prefix
class TestHelper
gem 'ignored'
suffix/x`,
    `flag and %r{prefix
module TestHelpers
gem 'ignored'
suffix}x`,
    `flag or /prefix
class TestHelper
gem 'ignored'
suffix/x`,
    'pattern = /#{ flag && /nested/.source }; end; gem "ignored"/x',
    String.raw`pattern = /prefix\/
class TestHelper
gem 'ignored'
suffix/x`,
    `pattern = %r{prefix{nested}
module TestHelpers
gem 'ignored'
suffix}x`,
    'pattern = /#{ 8 / 2 }; end; gem "ignored"/x',
    'pattern = /#{ "a/b" }; end; gem "ignored"/x',
    'pattern = /#{ %q(}/) }; end; gem "ignored"/x',
    'pattern = %r{#{ { path: "}" }[:path] }; end; gem "ignored"}x',
    'pattern = /#{ "#{ /nested/.source }" }; end; gem "ignored"/x',
    'pattern = /#{ ?/ }; end; gem "ignored"/x',
    'pattern = flag ? /#{ "a/b" }; end; gem "ignored"/x : /fallback/',
    'pattern = flag ?/prefix; end; gem "ignored"/x : /fallback/',
  ];

  bodies.forEach((body) => {
    const gemfile = `group :test do
  ${body}
  gem 'rspec'
end
gem 'rack'`;

    assert.equal(isProductionGem(gemfile, 'rspec'), false, body);
    assert.equal(isProductionGem(gemfile, 'rack'), true, body);
    assert.equal(isProductionGem(gemfile, 'ignored'), false, body);
  });
});
