/**
 * Templating without code execution: placeholders are paths into data, values are escaped in
 * HTML, prototype names are refused, missing values fail instead of printing nothing.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  escapeHtml,
  html,
  renderTemplate,
  SafeHtml,
  type TemplateData,
  trustedHtml,
} from '../../src/mail/template.ts'
import { thrown } from './helpers.ts'

describe('mail templates', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    )
  })

  it('html`` escapes interpolations, keeps nested html``, joins lists, drops null/false', () => {
    const name = '<script>alert(1)</script>'
    const rows = html`<ul>${['a<b', 'c'].map((item) => html`<li>${item}</li>`)}</ul>`
    const out = html`<p title="${'"x"'}">Hi ${name} ${3} ${10n} ${true}</p>${rows}${null}${undefined}${false}`
    expect(out).toBeInstanceOf(SafeHtml)
    expect(out.value).toBe(
      '<p title="&quot;x&quot;">Hi &lt;script&gt;alert(1)&lt;/script&gt; 3 10 true</p><ul><li>a&lt;b</li><li>c</li></ul>',
    )
    expect(String(out)).toBe(out.value)
    expect(html`${trustedHtml('<b>ok</b>')}`.value).toBe('<b>ok</b>')
  })

  it('html`` refuses objects and functions instead of printing [object Object]', () => {
    const error = thrown(() => html`<p>${{ a: 1 } as unknown as string}</p>`)
    expect(error.reason).toBe('template')
    expect(thrown(() => html`${(() => 1) as unknown as string}`).reason).toBe('template')
  })

  it('renders {{ placeholders }} with dotted paths, escaping only in HTML', () => {
    const data: TemplateData = { user: { name: 'Ada & <Co>' }, total: 12.5, ok: false, big: 9n }
    expect(
      renderTemplate(
        '<p>{{ user.name }} {{total}} {{ ok }} {{big}}</p>',
        data,
        'html',
        'content.html',
      ),
    ).toBe('<p>Ada &amp; &lt;Co&gt; 12.5 false 9</p>')
    expect(renderTemplate('Hi {{ user.name }}', data, 'text', 'content.text')).toBe('Hi Ada & <Co>')
    expect(
      renderTemplate('{{ link }}', { link: html`<a href="/x">x</a>` }, 'html', 'content.html'),
    ).toBe('<a href="/x">x</a>')
  })

  it('writes a literal {{ for @{{', () => {
    expect(
      renderTemplate('Use @{{ name }} in templates, {{ name }}', { name: 'Ada' }, 'text', 't'),
    ).toBe('Use {{ name }} in templates, Ada')
  })

  it('fails on a missing, null or non-scalar value, naming the placeholder', () => {
    for (const data of [{}, { name: null }, { name: undefined }, { name: { first: 'A' } }]) {
      const error = thrown(() =>
        renderTemplate('Hi {{ name }}', data as TemplateData, 'text', 'content.text'),
      )
      expect(error.reason).toBe('template')
      expect(error.params).toMatchObject({ field: 'content.text', variable: 'name' })
    }
    expect(thrown(() => renderTemplate('{{ a.b }}', { a: 'text' }, 'text', 't')).reason).toBe(
      'template',
    )
  })

  it('refuses expressions and anything that is not a plain path', () => {
    for (const template of [
      '{{ a + b }}',
      '{{ fn() }}',
      '{{ a[0] }}',
      '{{ }}',
      'x {{ open',
      '{{#each x}}',
    ])
      expect(thrown(() => renderTemplate(template, { a: 1 }, 'html', 'content.html')).reason).toBe(
        'template',
      )
  })

  it('never reads prototype properties', () => {
    for (const path of ['__proto__', 'constructor', 'a.constructor', 'a.__proto__.x', 'prototype'])
      expect(
        thrown(() => renderTemplate(`{{ ${path} }}`, { a: { b: 'x' } }, 'text', 't')).reason,
      ).toBe('template')
    // Inherited properties are not data.
    const inherited = Object.create({ secret: 'from the prototype' }) as TemplateData
    expect(thrown(() => renderTemplate('{{ secret }}', inherited, 'text', 't')).reason).toBe(
      'template',
    )
    // A class instance is not a plain record.
    class Box {
      readonly value = 'boxed'
    }
    expect(
      thrown(() =>
        renderTemplate(
          '{{ box.value }}',
          { box: new Box() } as unknown as TemplateData,
          'text',
          't',
        ),
      ).reason,
    ).toBe('template')
  })

  it('a rendered HTML value never contains markup from the data (property)', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        const out = renderTemplate('<p>{{ v }}</p>', { v: value }, 'html', 't')
        return !/[<>"']/.test(out.slice(3, -4))
      }),
    )
  })
})
