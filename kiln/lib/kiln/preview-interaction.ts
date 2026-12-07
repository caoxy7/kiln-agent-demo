export const previewInteraction = String.raw`
function identify(node) {
  if (node.id && document.querySelector('#' + CSS.escape(node.id)) === node) return '#' + CSS.escape(node.id);
  const path = [];
  while (node && node !== document.body && path.length < 8) {
    const peers = node.parentElement && Array.from(node.parentElement.children).filter(peer => peer.localName === node.localName);
    if (!peers) return null;
    path.unshift(node.localName + ':nth-of-type(' + (peers.indexOf(node) + 1) + ')');
    node = node.parentElement;
  }
  if (node !== document.body) return null;
  return ['body', ...path].join(' > ');
}

function installRecorder() {
  let enabled = false;
  let fieldValues = new WeakMap();
  window.addEventListener('message', event => {
    if (event.source !== parentWindow || event.data?.type !== 'kiln-record' || event.data.instanceId !== connection.instanceId) return;
    enabled = event.data.enabled === true;
    fieldValues = new WeakMap();
  });
  const record = (node, action) => {
    const target = identify(node);
    if (target && target.length <= 240) send('record', { step: { ...action, target } });
  };
  const recordInput = node => {
    if (!(node instanceof HTMLInputElement && ['text', 'search'].includes(node.type) || node instanceof HTMLTextAreaElement)
      || node.autocomplete && /password|email|tel|cc-|one-time-code/.test(node.autocomplete)
      || node.value.length > 120 || fieldValues.get(node) === node.value) return;
    fieldValues.set(node, node.value);
    record(node, {type:'input', value:node.value});
  };
  document.addEventListener('change', event => {
    if (!enabled || !event.isTrusted) return;
    if (event.target instanceof HTMLSelectElement) record(event.target, {type:'select', value:event.target.value.slice(0, 120)});
    else recordInput(event.target);
  }, true);
  document.addEventListener('click', event => {
    if (!enabled || !event.isTrusted || event.detail === 0 || !(event.target instanceof Element)) return;
    const control = event.target.closest('button, input[type=button], input[type=submit], input[type=checkbox], input[type=radio], label, [role=button]');
    if (control) record(control, {type:'click'});
  }, true);
  document.addEventListener('keydown', event => {
    if (!enabled || !event.isTrusted || event.repeat || event.isComposing || !(event.target instanceof Element)
      || !['Enter','ArrowRight','ArrowDown','ArrowLeft','ArrowUp'].includes(event.key)) return;
    if (event.key === 'Enter') recordInput(event.target);
    record(event.target, {type:'key', key:event.key});
  }, true);
}

async function executeChecks(steps) {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const text = node => (node.innerText ?? node.textContent ?? '').trim();
  const point = node => { const { x, y } = node.getBoundingClientRect(); return { x, y }; };
  const outputs = [];
  let origin, previous, before;
  for (const step of steps) {
    try {
      const node = step.target === undefined ? null : document.querySelector(step.target);
      if (step.target !== undefined && !node) throw new Error('找不到目标 ' + step.target);
      let detail = '操作已执行。';
      switch (step.type) {
        case 'ready': detail = '网页脚本已启动。'; break;
        case 'input':
          if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) || node.disabled || node.readOnly) throw new Error('目标无法输入。');
          node.focus(); node.value = step.value;
          node.dispatchEvent(new Event('input', {bubbles:true}));
          node.dispatchEvent(new Event('change', {bubbles:true}));
          break;
        case 'click':
          if (!(node instanceof HTMLElement) || node.matches(':disabled')) throw new Error('目标无法点击。');
          node.focus(); node.click(); break;
        case 'key': {
          if (node instanceof HTMLElement) node.focus();
          const ok = node.dispatchEvent(new KeyboardEvent('keydown', {key:step.key, bubbles:true, cancelable:true}));
          if (ok && step.key === 'Enter' && node instanceof HTMLInputElement) node.form?.requestSubmit();
          break;
        }
        case 'select': {
          if (!(node instanceof HTMLSelectElement) || node.disabled) throw new Error('目标不是可用的选择框。');
          const option = Array.from(node.options).find(item => !item.disabled && (step.value === undefined ? !!item.value && item.value !== node.value : item.value === step.value));
          if (!option) throw new Error('找不到要选择的分组。');
          node.value = option.value;
          node.dispatchEvent(new Event('change', {bubbles:true}));
          detail = '选中「' + option.text.slice(0, 120) + '」。'; break;
        }
        case 'text': {
          for (let attempt = 0; attempt < 7 && !text(node).includes(step.value); attempt++) await pause(100);
          if (!text(node).includes(step.value)) throw new Error('没有出现「' + step.value + '」。观察到：' + text(node).slice(0, 75));
          detail = '观察到「' + step.value + '」。'; break;
        }
        case 'position': origin = previous = point(node); detail = '已记录起始坐标。'; break;
        case 'moved': {
          if (!previous) throw new Error('请先记录起始位置。');
          const current = point(node);
          const x = Math.round(current.x - previous.x), y = Math.round(current.y - previous.y);
          detail = '位置变化 ' + x + 'px / ' + y + 'px。';
          const horizontal = step.axis === 'left' || step.axis === 'right';
          const displacement = horizontal ? x : y;
          const sign = step.axis === 'left' || step.axis === 'up' ? -1 : 1;
          if (displacement * sign <= 3 || Math.abs(horizontal ? y : x) > 5) throw new Error(detail);
          previous = current; break;
        }
        case 'origin': {
          const current = point(node);
          if (!origin || Math.abs(current.x - origin.x) > 5 || Math.abs(current.y - origin.y) > 5) throw new Error('方块没有回到起点。');
          detail = '与记录的起始位置一致。'; break;
        }
        case 'rememberText': before = text(node); detail = '已记录：' + before.slice(0, 180); break;
        case 'changedText':
          if (before === undefined || !text(node) || before === text(node)) throw new Error('筛选后显示值没有变化。');
          detail = '从「' + before.slice(0, 80) + '」变为「' + text(node).slice(0, 80) + '」。'; break;
        default: throw new Error('无法执行此步骤。');
      }
      await pause(90);
      if (failed) throw new Error('执行此步骤时网页脚本报错。');
      outputs.push({status:'passed', detail});
    } catch (error) {
      outputs.push({status:'failed', detail:String(error.message ?? error).slice(0, 250)});
      break;
    }
  }
  send('checks', { observations: outputs });
}
`;
