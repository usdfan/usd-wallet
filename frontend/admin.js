(function () {
  'use strict';
  var states = { queued: '等待处理', processing: '处理中', retry: '等待重试', awaiting_binding: '等待用户绑定', manual: '待人工处理', approved: '已批准', declined: '已拒绝', observed: '仅记录', closed: '申请已结束', superseded: '已有新申请' };
  var reasons = { bound: '已绑定且账号有效', unbound: '尚未绑定', account_unavailable: '账号不可用', paused: '已暂停', before_activation: '早于自动审核启用时间', old_request: '历史申请', configuration_changed: '配置已变化', configuration_inactive: '审核未启用', forum_unavailable: '论坛暂时无法查询', forum_invalid_response: '论坛返回无效', telegram_rate_limited: 'Telegram 限流', telegram_permission_denied: 'Telegram 权限不足', telegram_transport: 'Telegram 请求结果待核对', bot_token_invalid: 'Bot 凭据无效', invite_permission_lost: 'Bot 审批权限已丢失', membership_confirmed: '已核实当前是群成员', request_already_closed: '申请已被处理或取消', newer_request_exists: '已有更新的申请', restart_recovery: '正在恢复中断的任务', expired_or_configuration_changed: '申请已过期或配置已变化' };
  function date(value) { return value ? new Date(value).toLocaleString() : '—'; }
  Object.assign(reasons, { binding_expired: '等待绑定超过 24 小时', miniapp_not_enabled: '请先在 Telegram 启用 Bot 入群查询能力', guard_bot_required: '请在群设置中将此 Bot 设为 Guard Bot', delivery_unknown: '发送结果不确定，需人工检查', bot_changed: 'Bot 已更换，需人工检查旧消息', retry_deadline: '消息处理超过重试期限' });
  function reason(value) { return value === 'eligibility_expired' ? '正在重新核验最新资格' : reasons[value] || (String(value || '').indexOf('retry_deadline:') === 0 ? '重试超过 24 小时，需人工处理' : value || '—'); }
  AdminX.registerModulePage('usdfan-enhance', {
    init: function () {
      var root = document.getElementById('usdfan-tg-admin');
      if (!root) return;
      var reviewPanel = root.querySelector('#usdfan-tg-review-panel');
      var pushPanel = root.querySelector('#usdfan-tg-push-panel');
      var form = root.querySelector('#usdfan-tg-form');
      var pushForm = root.querySelector('#usdfan-tg-push-form');
      var reviewSave = root.querySelector('#usdfan-tg-save');
      var pairing = root.querySelector('#usdfan-tg-pairing');
      var pushSave = root.querySelector('#usdfan-tg-push-save');
      var filter = root.querySelector('#usdfan-tg-filter');
      var pushMounted = false;
      var routeForm = root.querySelector('#usdfan-route-form');
      var routeKey = root.querySelector('#usdfan-route-key');
      var routeSave = root.querySelector('#usdfan-route-save');
      var routeTest = root.querySelector('#usdfan-route-test');
      var routeStatus = root.querySelector('[data-key-status]');
      var routeMounted = false;
      var routeRevision;
      var routeConfigured = false;
      var hasVerifyOptions = false;
      var hadVerifyFilter = false;
      var filterReady = false;
      var tabs = Array.from(root.querySelectorAll('[role="tab"]'));
      var page = this;
      var offset = 0;
      var hasMore = false;
      var controller = new AbortController();
      var busy = false;
      function checked(value) {
        if ([true, 1, '1', 'true'].includes(value)) return true;
        if ([false, 0, '0', 'false', '', undefined].includes(value)) return false;
        throw new Error('原生开关值无效，请刷新后重试。');
      }
      async function routing(action, params) {
        var response = await LS.request('/admin/api/Module/Action',
          Object.assign({ module: 'usdfan-enhance', action: action }, params),
          { api_type: 'full', signal: controller.signal });
        if (response.code !== 1 || typeof response.data?.revision !== 'string') {
          throw new Error(response.msg || (action === 'routing_test' ? 'Jev 测试失败。' : '分版设置操作失败。'));
        }
        return response.data;
      }
      function routingValues() {
        var { enabled, groups, boards, rules, verify_types: types } = AdminX.collectFormData(routeForm);
        if (!Array.isArray(groups) || typeof boards !== 'string' || typeof rules !== 'string') {
          throw new Error('原生表单数据不完整，请刷新后重试。');
        }
        if (!groups.includes('verify') || (!hasVerifyOptions && types === undefined)) types = [];
        if (!Array.isArray(types)) throw new Error('无法读取所选认证类型，请刷新后重试。');
        return { enabled: checked(enabled), groups, types, boards, rules };
      }
      function savedRouting(data) {
        routeRevision = data.revision;
        routeConfigured = data.configured;
        routeTest.disabled = !routeConfigured;
        hadVerifyFilter = data.verify_types.length > 0;
        routeStatus.textContent = data.needs_key_refresh
          ? '旧版 Jev 凭据格式已失效。请重新填写 API Key 并保存，原有分版规则会保留。'
          : data.configured ? '已保存 Jev 密钥，可点击「测试 Jev」验证。' : '尚未配置 Jev 密钥。';
        routeStatus.dataset.level = data.needs_key_refresh ? 'error' : '';
        if (data.legacy) routeStatus.textContent += ' 已暂停旧版按用户分版。请勾选权限类型，确认范围后重新启用并保存。';
      }
      async function testRouting() {
        if (routeTest.disabled || routeSave.disabled) return;
        if (routeKey.value.trim()) {
          message('请先保存新密钥，或清空输入框以测试已保存的密钥。', 'error');
          return;
        }
        routeTest.disabled = routeSave.disabled = routeKey.disabled = true;
        routeStatus.textContent = '正在用示例测试 Jev…';
        try {
          var data = await routing('routing_test');
          if (controller.signal.aborted || !root.isConnected) return;
          routeStatus.textContent = data.revision !== routeRevision ? '设置已变化，请刷新后重试。'
            : data.matched ? 'Jev 调用成功，示例已正确分类。' : 'Jev 调用成功，示例未匹配预期板块或置信度不足。';
        } catch (e) {
          if (!controller.signal.aborted) routeStatus.textContent = e.message || 'Jev 测试失败。';
        } finally {
          if (!controller.signal.aborted) routeTest.disabled = routeSave.disabled = routeKey.disabled = false;
        }
      }
      async function mountRouting() {
        if (routeMounted) return;
        routeMounted = true;
        routeStatus.textContent = '正在加载分版设置…';
        try {
          var data = await routing('routing_get');
          if (controller.signal.aborted || !root.isConnected) return;
          if (routeForm.closest('[hidden]')) {
            routeMounted = false;
            return;
          }
          var controls = Object.fromEntries(data.fields.map(f => [f.id, f]));
          var { enabled, groups, verify_types, boards, rules, ...extra } = controls;
          function choices(field) {
            if (field.type !== 'checkbox' || typeof field.options !== 'object' || Array.isArray(field.options) ||
                !field.value.every(id => Object.hasOwn(field.options, id))) throw new Error();
            return Object.keys(field.options).length > 0;
          }
          if (Object.keys(extra).length || Object.keys(controls).length !== data.fields.length ||
              enabled.type !== 'switcher' || boards.type !== 'bbs_list' || rules.type !== 'textarea' || !choices(groups)) throw new Error();
          hasVerifyOptions = choices(verify_types);
          await AdminX.renderFieldForm(routeForm, data.fields, 'usdfan_routing');
          if (controller.signal.aborted || !root.isConnected) return;
          // Verify what the native controls actually mounted before enabling Save.
          var initial = routingValues();
          function matches(saved, actual) { return saved.length === actual.length && saved.every(id => actual.includes(id)); }
          if (initial.enabled !== data.enabled || !matches(data.groups, initial.groups) ||
              (initial.groups.includes('verify') && !matches(data.verify_types, initial.types))) throw new Error();
          savedRouting(data);
          routeKey.disabled = routeSave.disabled = false;
        } catch (_) {
          if (!controller.signal.aborted) routeStatus.textContent = '无法加载原生分版表单，请检查 LightSNS 版本并刷新电脑端后台。';
        }
      }
      async function submitRouting(event) {
        event.preventDefault();
        if (routeSave.disabled || (event.submitter && event.submitter !== routeSave)) return;
        routeTest.disabled = routeSave.disabled = routeKey.disabled = routeForm.inert = true;
        try {
          var { enabled, groups, types, boards, rules } = routingValues();
          if (groups.includes('verify') && hadVerifyFilter && !types.length && !window.confirm('清空指定类型后，将匹配所有有效认证用户。确认保存？')) return;
          var data = await routing('routing_save', {
            enabled: enabled ? '1' : '0', revision: routeRevision, key: routeKey.value,
            groups: JSON.stringify(groups), verify_types: JSON.stringify(types), boards, rules
          });
          if (controller.signal.aborted || !root.isConnected) return;
          savedRouting(data);
          message('分版设置已保存。', 'success');
        } catch (e) {
          if (!controller.signal.aborted && root.isConnected) message(e.message || '分版设置保存失败。', 'error');
        } finally {
          routeKey.value = '';
          if (!controller.signal.aborted) {
            routeSave.disabled = routeKey.disabled = routeForm.inert = false;
            routeTest.disabled = !routeConfigured;
          }
        }
      }
      function selectTab(tab) {
        tabs.forEach(function (item) {
          var selected = item === tab;
          item.setAttribute('aria-selected', String(selected));
          item.tabIndex = selected ? 0 : -1;
          document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
        });
        if (tab.id === 'usdfan-route-tab') mountRouting();
        if (tab.id === 'usdfan-tg-push-tab' && !pushMounted) {
          pushMounted = true;
          renderPush(initial.push);
        }
      }
      function tabKey(event) {
        var index = tabs.indexOf(event.target);
        if (index < 0) return;
        var next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        selectTab(tabs[next]);
        tabs[next].focus();
      }
      function message(text, level) { var node = root.querySelector('#usdfan-tg-message'); node.textContent = text; node.dataset.level = level || ''; }
      async function renderNative(target, name, fields, values) {
        if (typeof AdminX.collectFormData !== 'function') throw new Error();
        fields.forEach(function (field) {
          var value = values[field.id];
          if (typeof value !== (field.type === 'switcher' ? 'boolean' : 'string')) throw new Error();
          field.value = field.default = value;
        });
        await AdminX.renderFieldForm(target, fields, name);
      }
      function formError(target) {
        if (!controller.signal.aborted) target.textContent = '原生表单无法加载，请检查 LightSNS 版本并刷新电脑端后台。';
      }
      async function renderPush(data) {
        pushSave.disabled = true;
        try {
          await renderNative(pushForm, 'usdfan_push', [
            { id: 'push_enabled', type: 'switcher', title: '启用推送' },
            { id: 'channel_id', type: 'text', title: 'Telegram 频道 ID', placeholder: '-100…', maxlength: 20, desc: '填写数字频道 ID，并给 Bot 配置在频道中发布消息的权限。' }
          ], { push_enabled: data.enabled, channel_id: data.channel_id });
          if (!controller.signal.aborted) pushSave.disabled = false;
        } catch (_) { formError(pushForm); }
      }
      async function renderReview(settings) {
        reviewSave.disabled = pairing.disabled = true;
        try {
          if (!['off', 'observe', 'auto'].includes(settings.mode) || !['miniapp', 'legacy'].includes(settings.join_flow)) throw new Error();
          await renderNative(form, 'usdfan_review', [
            { id: 'review_enabled', type: 'switcher', title: '启用群审核', desc: '关闭后停止审核。开启后默认只记录判断，不处理入群申请。' },
            { id: 'auto_review', type: 'switcher', title: '自动审批', desc: '仅在群审核开启时生效。打开后 Bot 会实际批准或拒绝入群申请。' },
            { id: 'join_flow', type: 'select', title: '入群流程', options: { miniapp: 'Mini App 审核页', legacy: '普通入群申请' }, desc: '审核页直接识别 Telegram 身份。请先启用 Bot 入群查询能力，并将其选为目标群的 Guard Bot。' },
            { id: 'group', type: 'text', title: 'Telegram 目标群', placeholder: '@群用户名 或 -100… 群 ID', desc: '公开群需开启审批新成员，Bot 需有管理员审批权限。' },
            { id: 'worker_url', type: 'text', title: 'Cloudflare Worker 地址', required: true, placeholder: 'https://usdfan-telegram.你的子域.workers.dev', desc: '填写不带路径的 HTTPS 地址。' },
            { id: 'bind_url', type: 'text', title: '绑定入口', placeholder: '留空使用论坛首页', desc: '填写本站已有的账号设置地址。' },
            { id: 'instruction', type: 'textarea', rows: 3, title: '未绑定时的说明', required: true, desc: '最多 1000 字。' },
            { id: 'welcome_template', type: 'textarea', rows: 3, title: '入群欢迎语', desc: '支持 {username}（完整 Telegram 用户名，无用户名时取完整昵称）、{userid}（Telegram 数字 ID）。按纯文本发送，成功后 120 秒删除；留空关闭欢迎消息。' }
          ], Object.assign({}, settings, { review_enabled: settings.mode !== 'off', auto_review: settings.mode === 'auto' }));
          if (!controller.signal.aborted) reviewSave.disabled = pairing.disabled = false;
        } catch (_) { formError(form); }
      }
      function local(data) {
        if (!data) return;
        root.querySelector('#usdfan-tg-native').textContent = '原生 Bot：' + (data.bot_username ? '@' + data.bot_username : '尚未设置用户名') + '；Token ' + (data.bot_configured ? '已配置' : '尚未配置') + '；' + (data.paired ? '已保存配对密钥' : '尚未配对');
        root.querySelector('#usdfan-tg-sync').textContent = data.synced ? '当前配置已同步到 Cloudflare。' : '当前配置尚未同步。' + (data.sync_error && data.sync_error !== 'pending_sync' ? ' ' + data.sync_error : '');
      }
      function status(data) {
        if (!data || data.items || (data.owned === undefined && data.mode === undefined)) return;
        var node = root.querySelector('#usdfan-tg-status'); node.replaceChildren();
        var dl = document.createElement('dl');
        var fields = data.owned !== undefined ? { '回调已注册': data.configured ? '是' : '否', '由本模块管理': data.owned ? '是' : '否', '其他回调冲突': data.foreign ? '是' : '否', '待投递事件': data.pending_update_count || 0, '投递错误': data.delivery_error ? '存在，请检查部署和密钥' : '无' } : { '云端模式': ({ off: '关闭', observe: '仅记录', auto: '自动审核' })[data.mode] || '未配置', '目标群': (data.chat_title || '') + ' ' + (data.chat_id || ''), 'Bot': data.bot_username ? '@' + data.bot_username : '未配置', '下次处理': date(data.next_alarm_at), '运行提示': reason(data.alert), '记录统计': Object.keys(data.counts || {}).map(function (key) { return (states[key] || key) + ' ' + data.counts[key]; }).join('，') || '暂无记录' };
        Object.keys(fields).forEach(function (key) { var dt = document.createElement('dt'); dt.textContent = key; var dd = document.createElement('dd'); dd.textContent = fields[key]; dl.append(dt, dd); }); node.append(dl);
        if (data.mode !== undefined) {
          var extra = { '入群流程': data.join_flow === 'miniapp' ? 'Mini App 审核页' : '普通申请', 'Bot 支持入群查询': data.miniapp_supported ? '是' : '尚未启用', '群 Guard Bot 已配置': data.guard_configured ? '是' : '尚未配置', '审核页地址': data.miniapp_url || '—', '欢迎消息待删除': data.welcome_counts && data.welcome_counts.delete || 0, '欢迎消息需人工检查': data.welcome_counts && data.welcome_counts.manual || 0 };
          Object.keys(extra).forEach(function (key) { var dt = document.createElement('dt'); dt.textContent = key; var dd = document.createElement('dd'); dd.textContent = extra[key]; dl.append(dt, dd); });
        }
      }
      function events(data) {
        var tbody = root.querySelector('#usdfan-tg-events'); tbody.replaceChildren(); hasMore = data.has_more;
        (data.items || []).forEach(function (item) {
          var tr = document.createElement('tr');
          [date(item.request_date * 1000), item.user_id, states[item.status] || item.status, reason(item.reason), item.attempts].forEach(function (value) { var td = document.createElement('td'); td.textContent = value; tr.append(td); });
          var welcome = document.createElement('td'); welcome.textContent = ({ pending: '待发送', sending: '发送中', delete: '已发送，待删除', done: item.welcome_reason === 'paused' ? '已取消' : '已删除', manual: '需人工检查' })[item.welcome_state] || '—'; if (item.welcome_reason) welcome.textContent += '：' + reason(item.welcome_reason); tr.append(welcome);
          var td = document.createElement('td');
          if (['manual', 'retry', 'awaiting_binding'].indexOf(item.status) !== -1) { var button = document.createElement('button'); button.type = 'button'; button.dataset.tgRetry = item.event_key; button.textContent = '重新核验并处理'; td.append(button); }
          tr.append(td); tbody.append(tr);
        });
        if (!tbody.children.length) { var tr = document.createElement('tr'); var td = document.createElement('td'); td.colSpan = 7; td.textContent = '暂无记录'; tr.append(td); tbody.append(tr); }
        root.querySelector('#usdfan-tg-page').textContent = String(offset / 30 + 1);
      }
      async function action(name, params) {
        if (busy) return;
        busy = true;
        var buttons = root.querySelectorAll('.usdfan-tg-tabs button:enabled, [data-tg-action]:enabled, [data-tg-page]:enabled, [data-tg-retry]:enabled');
        reviewPanel.inert = pushPanel.inert = true;
        buttons.forEach(function (b) { b.disabled = true; });
        try {
          var response = await LS.request('/admin/api/Module/Action', Object.assign({ module: 'usdfan-enhance', action: 'telegram_admin_' + name }, params || {}), { api_type: 'full', timeout: 60000, signal: controller.signal });
          if (controller.signal.aborted || !root.isConnected) return;
          if (response.code !== 1) throw new Error(response.msg || '操作失败');
          var data = response.data || {};
          if (name === 'push_save') {
            await renderPush(data.push);
            if (controller.signal.aborted) return;
            message('推送设置已保存。', 'success');
            return;
          }
          local(data.local);
          if (name === 'save' || name === 'webhook_remove') await renderReview(data.local && data.local.settings);
          if (controller.signal.aborted) return;
          if (data.cloud && data.cloud.items) events(data.cloud); else status(data.cloud);
          message(name === 'save' && data.synchronized === false ? '设置已保存，但尚未同步。请检查云端部署后重新同步。' : '操作完成。', name === 'save' && data.synchronized === false ? 'error' : 'success');
        } catch (error) {
          if (!controller.signal.aborted && root.isConnected) {
            // The host pauses locally before removing the remote webhook. Never restore a stale auto mode.
            if (name === 'webhook_remove') {
              reviewSave.disabled = pairing.disabled = true;
              pairing.value = '';
              form.textContent = '请刷新页面，核实当前群审核状态后再保存。';
            }
            message(error.message || error.msg || '请求失败', 'error');
            if (['save', 'sync', 'webhook_remove'].indexOf(name) !== -1) root.querySelector('#usdfan-tg-sync').textContent = '尚未确认云端状态，请检查后重新同步。';
          }
        }
        finally {
          busy = false;
          if (name === 'save') pairing.value = '';
          if (!controller.signal.aborted && root.isConnected) {
            reviewPanel.inert = pushPanel.inert = false;
            buttons.forEach(function (b) { b.disabled = false; });
          }
        }
      }
      function click(event) {
        var button = event.target.closest('button'); if (!button || !root.contains(button)) return;
        if (tabs.includes(button)) { selectTab(button); return; }
        if (button.dataset.tgRetry) { action('retry', { event_key: button.dataset.tgRetry }); return; }
        var name = button.dataset.tgAction;
        if (button.dataset.tgPage || name === 'events') {
          if (busy) return;
          var next = button.dataset.tgPage;
          if ((next === 'next' && !hasMore) || (next === 'previous' && !offset)) return;
          try {
            if (!filterReady) throw new Error();
            var selected = AdminX.collectFormData(filter).status;
            if (selected !== 'all' && !Object.hasOwn(states, selected)) throw new Error();
            offset = next === 'next' ? offset + 30 : next === 'previous' ? offset - 30 : 0;
            action('events', { offset: String(offset), status: selected === 'all' ? '' : selected });
          } catch (_) { message('审核筛选器尚未就绪，请稍后重试。', 'error'); }
        } else if (name) action(name);
      }
      function submit(event) {
        event.preventDefault();
        if (busy || reviewSave.disabled || (event.submitter && event.submitter !== reviewSave)) return;
        try {
          var data = AdminX.collectFormData(form);
          var config = { mode: !checked(data.review_enabled) ? 'off' : checked(data.auto_review) ? 'auto' : 'observe' };
          ['group', 'worker_url', 'instruction', 'bind_url', 'join_flow', 'welcome_template'].forEach(function (key) { config[key] = data[key]; });
          action('save', { config: JSON.stringify(config), pairing_secret: pairing.value });
        } catch (_) {
          pairing.value = '';
          message('无法读取群审核设置，请刷新后重试。', 'error');
        }
      }
      function submitPush(event) {
        event.preventDefault();
        if (busy || pushSave.disabled || (event.submitter && event.submitter !== pushSave)) return;
        try {
          var data = AdminX.collectFormData(pushForm);
          action('push_save', { config: JSON.stringify({ enabled: checked(data.push_enabled), channel_id: data.channel_id }) });
        } catch (_) { message('无法读取推送设置，请刷新后重试。', 'error'); }
      }
      function preventSubmit(event) { event.preventDefault(); }
      routeForm.addEventListener('submit', submitRouting);
      routeTest.addEventListener('click', testRouting);
      root.addEventListener('click', click);
      root.addEventListener('keydown', tabKey);
      form.addEventListener('submit', submit);
      pushForm.addEventListener('submit', submitPush);
      var initial = AdminX.currentPageData || {};
      local(initial);
      renderReview(initial.settings);
      filter.addEventListener('submit', preventSubmit);
      renderNative(filter, 'usdfan_review_filter', [
        { id: 'status', type: 'select', title: '审核状态', options: { all: '全部', awaiting_binding: '等待用户绑定', approved: '已批准', declined: '已拒绝', observed: '仅记录', retry: '等待重试', manual: '待人工处理', closed: '申请已结束' } }
      ], { status: 'all' }).then(function () { filterReady = true; }).catch(function () { formError(filter); });
      page.cleanup = function () {
        controller.abort();
        root.removeEventListener('click', click);
        root.removeEventListener('keydown', tabKey);
        pairing.value = routeKey.value = '';
        filter.removeEventListener('submit', preventSubmit);
        routeForm.removeEventListener('submit', submitRouting);
        routeTest.removeEventListener('click', testRouting);
        form.removeEventListener('submit', submit);
        pushForm.removeEventListener('submit', submitPush);
      };
    },
    reset: function () { if (this.cleanup) this.cleanup(); this.cleanup = null; }
  });
})();
