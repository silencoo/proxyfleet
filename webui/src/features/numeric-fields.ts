import { tr } from '../i18n';

// Plain text fields use inputmode for the mobile keyboard. Apply the limits
// through the form validation API so an invalid draft cannot be silently parsed.
const selector = 'input[data-min][inputmode]';

export function validateNumericField(field: HTMLInputElement): void {
  const decimal = field.inputMode === 'decimal';
  const raw = field.value;
  const value = Number(raw);
  const {min, max, step} = field.dataset;
  let message = '';
  if (raw !== '' && field.willValidate) {
    const valid = decimal ? /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) : /^\d+$/.test(raw);
    if (!valid || !Number.isFinite(value) || (!decimal && !Number.isSafeInteger(value))) {
      message = tr(decimal ? '请输入有效的小数。' : '请输入非负整数。');
    } else if (value < Number(min) || (max !== undefined && value > Number(max))) {
      message = max !== undefined
        ? tr('请输入 {min} 到 {max} 之间的值。',{min:min!,max})
        : tr('请输入不小于 {min} 的值。',{min:min!});
    } else if (step === '0.01' && (raw.split('.')[1] || '').replace(/0+$/,'').length > 2) {
      message = tr('最多保留两位小数。');
    }
  }
  field.setCustomValidity(message);
}

export function installNumericFields(): void {
  window.proxyFleetI18n?.registerMessages?.({
    '请输入有效的小数。':'Enter a decimal number.',
    '请输入非负整数。':'Enter a whole number of zero or more.',
    '请输入 {min} 到 {max} 之间的值。':'Enter a value between {min} and {max}.',
    '请输入不小于 {min} 的值。':'Enter a value of at least {min}.',
    '最多保留两位小数。':'Use up to two decimal places.',
  });
  document.addEventListener('input',event => {
    const field = event.target;
    if (!(field instanceof HTMLInputElement) || !field.matches(selector)) return;
    // Some phone keyboards supply a comma as their decimal separator.
    if (field.inputMode === 'decimal' && /^\d*,\d*$/.test(field.value)) {
      const comma = field.value.indexOf(',');
      field.setRangeText('.',comma,comma+1,'preserve');
    }
    validateNumericField(field);
  },true);
  document.addEventListener('submit',event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    form.querySelectorAll<HTMLInputElement>(selector).forEach(validateNumericField);
    if (!form.reportValidity()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  },true);
  document.addEventListener('proxyfleet:language',() => {
    document.querySelectorAll<HTMLInputElement>(selector+':invalid').forEach(validateNumericField);
  });
}
