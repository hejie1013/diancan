package com.liziwei626.diancan;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Main-thread views. Keep one instance per signed-in user, not across account changes. */
public final class NativeOrders {
    public interface Host {
        void api(String method, String path, JSONObject body, Reply cb);
        void navigate(String page);
        void toast(String text);
        void back();
    }

    public interface Reply {
        void done(Object result, String error);
    }

    private static final int FILL = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private static final int PAGE = 0xfffffaf3, WHITE = 0xffffffff, INK = 0xff30261f;
    private static final int MUTED = 0xff77685e, BORDER = 0xffefe4d9, FAINT = 0xfffaf6f0;
    private static final int FLAME = 0xffc6470c, PEACH = 0xffffebdf, RED = 0xffae3530;
    private static final int ROSE = 0xffffeeea, GREEN = 0xff19704b, MINT = 0xffe4f6ea;
    private static final int NOTE_LIMIT = 120, QTY_LIMIT = 99;
    private static final String[] STATES = {"", "pending", "confirmed", "cancelled"};
    private static final String[] LABELS = {"全部", "待确认", "已确认", "已取消"};
    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.CHINA);
    private static final DateTimeFormatter CLOCK = DateTimeFormatter.ofPattern("HH:mm:ss", Locale.CHINA);

    private final Activity activity;
    private final Host host;
    private Screen current;
    private String draft = "";
    private String currentPage;
    private String currentOrderId;

    public NativeOrders(Activity activity, Host host) {
        this.activity = activity;
        this.host = host;
    }

    public View show(String page, String orderId) {
        dispose();
        currentPage = page;
        currentOrderId = orderId == null ? "" : orderId;
        Screen screen = new Screen(page, orderId);
        current = screen;
        screen.build();
        screen.load();
        return screen.root;
    }

    /** Reuse a page kept alive while a recipe detail is open above it. */
    public View resume(String page, String orderId) {
        String order = orderId == null ? "" : orderId;
        if (current == null || !page.equals(currentPage) || !order.equals(currentOrderId)) return null;
        current.load();
        return current.root;
    }

    /** Called by the host's event stream, including on return to the foreground. */
    public void refresh() {
        if (current != null) current.load();
    }

    public void dispose() {
        Screen old = current;
        current = null;
        currentPage = null;
        currentOrderId = null;
        if (old != null) {
            old.closeDialog();
            old.hideKeyboard();
        }
    }

    // A Screen owns its requests, dialog and listeners. Old callbacks cannot touch a new page.
    private final class Screen {
        final boolean cart, admin;
        final LinearLayout root = column();
        final LinearLayout notice = column();
        final TextView summary = text("正在加载…", 13, MUTED, false);
        final TextView refreshButton = action("刷新", FLAME, PEACH, v -> load());
        final TextView[] filters = new TextView[STATES.length];
        final List<JSONObject> visible = new ArrayList<>();
        final String path;
        long target;
        boolean loading, writing, reload, stale, loaded, placing;
        String synced = "";
        AlertDialog dialog;
        String dialogKey;
        int filter;
        JSONArray data = new JSONArray();
        ListView orders;
        OrderRows adapter;
        LinearLayout dishes, checkout;
        ScrollView basket;
        EditText note;
        TextView total, submit;
        long portions;

        Screen(String page, String orderId) {
            cart = "cart".equals(page);
            admin = "admin".equals(page);
            path = cart ? "/api/cart" : admin ? "/api/admin/orders" : "/api/orders";
            try { target = orderId == null ? 0 : Math.max(0, Long.parseLong(orderId)); }
            catch (NumberFormatException ignored) { target = 0; }
        }

        boolean active() {
            return current == this && !activity.isFinishing() && !activity.isDestroyed();
        }

        void build() {
            root.setBackgroundColor(PAGE);
            root.setFocusableInTouchMode(true);
            root.setGravity(Gravity.CENTER_HORIZONTAL);
            int margin = activity.getResources().getConfiguration().screenWidthDp >= 600 ? 24 : 14;
            root.setPadding(dp(margin), dp(10), dp(margin), 0);
            root.addOnLayoutChangeListener((v, left, top, right, bottom, a, b, c, d) -> {
                int width = right - left;
                int side = Math.max(dp(margin), (width - dp(cart ? 710 : 1040)) / 2);
                if (root.getPaddingLeft() != side) root.setPadding(side, dp(10), side, 0);
                if (!cart && adapter != null) adapter.resize(width - 2 * side);
            });
            LinearLayout header = row();
            TextView back = action("‹ 返回", FLAME, WHITE, v -> {
                if (active() && !writing) host.back();
            });
            back.setTextSize(14);
            back.setPadding(dp(8), dp(8), dp(10), dp(8));
            header.addView(back, new LinearLayout.LayoutParams(WRAP, WRAP));
            LinearLayout.LayoutParams titleParams = weight();
            titleParams.leftMargin = dp(10);
            LinearLayout title = column();
            title.addView(text(cart ? "购物车" : admin ? "接单管理" : "我的订单", 24, INK, true));
            title.addView(summary);
            header.addView(title, titleParams);
            header.addView(refreshButton);
            add(root, header, 0, 8);
            if (!cart) buildFilters();
            notice.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            root.addView(notice, new LinearLayout.LayoutParams(FILL, WRAP));
            if (cart) buildCart();
            else buildOrders();
        }

        void buildFilters() {
            LinearLayout rail = row();
            rail.setBackground(shape(WHITE, 16, BORDER));
            rail.setPadding(dp(3), dp(3), dp(3), dp(3));
            for (int i = 0; i < filters.length; i++) {
                final int tab = i;
                TextView button = action(LABELS[i], MUTED, WHITE, v -> {
                    if (!active() || filter == tab) return;
                    filter = tab;
                    target = 0;
                    updateFilters();
                    if (loaded) renderOrders(true);
                });
                button.setPadding(0, dp(6), 0, dp(6));
                button.setTextSize(14);
                filters[i] = button;
                rail.addView(button, weight());
            }
            updateFilters();
            add(root, rail, 2, 10);
        }

        void updateFilters() {
            for (int i = 0; i < filters.length; i++) {
                boolean chosen = i == filter;
                filters[i].setSelected(chosen);
                filters[i].setTextColor(chosen ? WHITE : MUTED);
                filters[i].setBackground(ripple(chosen ? FLAME : WHITE, 13));
            }
        }

        void buildOrders() {
            orders = new ListView(activity);
            orders.setDivider(null);
            orders.setSelector(android.R.color.transparent);
            orders.setItemsCanFocus(true);
            orders.setClipToPadding(false);
            orders.setPadding(0, 0, 0, dp(14));
            adapter = new OrderRows();
            orders.setAdapter(adapter);
            root.addView(orders, fillSpace());
        }

        void buildCart() {
            basket = new ScrollView(activity);
            basket.setVisibility(View.GONE);
            LinearLayout body = column();
            basket.addView(body);
            dishes = column();
            body.addView(dishes);
            LinearLayout memo = card(false);
            LinearLayout heading = row();
            heading.addView(text("订单备注", 16, INK, true), weight());
            TextView count = text("", 13, MUTED, false);
            heading.addView(count);
            memo.addView(heading);
            note = new EditText(activity);
            note.setTextColor(INK);
            note.setHintTextColor(MUTED);
            note.setTextSize(15);
            note.setBackground(shape(FAINT, 12, BORDER));
            note.setHint("选填，例如少盐、不要葱");
            note.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            note.setMinLines(2);
            note.setGravity(Gravity.TOP | Gravity.START);
            note.setPadding(dp(12), dp(10), dp(12), dp(10));
            note.setFilters(new InputFilter[]{new InputFilter.LengthFilter(NOTE_LIMIT)});
            note.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                @Override public void onTextChanged(CharSequence s, int start, int before, int added) {}
                @Override public void afterTextChanged(Editable s) {
                    if (current != Screen.this) return;
                    draft = s.toString();
                    count.setText(s.length() + " / " + NOTE_LIMIT);
                }
            });
            note.setText(draft);
            note.setSelection(note.length());
            add(memo, note, 10, 0);
            add(body, memo, 2, 12);
            root.addView(basket, fillSpace());
            checkout = row();
            checkout.setVisibility(View.GONE);
            checkout.setPadding(0, dp(8), 0, dp(10));
            total = text("", 17, INK, true);
            checkout.addView(total, weight());
            submit = action("确认下单", WHITE, FLAME, v -> confirmCheckout());
            submit.setPadding(dp(24), dp(12), dp(24), dp(12));
            checkout.addView(submit);
            root.addView(checkout);
        }

        // At most one GET in flight. A burst of events requests just one trailing read.
        void load() {
            if (!active()) return;
            if (loading || writing) {
                reload = true;
                return;
            }
            loading = true;
            reload = false;
            controls();
            host.api("GET", path, null, (value, error) -> {
                if (!active()) return;
                loading = false;
                JSONArray rows = cart ? cartItems(value) : value instanceof JSONArray ? (JSONArray) value : null;
                if (error != null || !valid(rows, cart)) {
                    fail(error == null ? "收到的清单不完整，请刷新。" : error, true);
                } else {
                    accept(rows);
                }
                controls();
                if (reload) load();
            });
        }

        void accept(JSONArray rows) {
            stale = false;
            loaded = true;
            synced = CLOCK.format(LocalTime.now());
            boolean changed = !data.toString().equals(rows.toString());
            data = rows;
            if (dialog != null && !dialogKey.equals(snapshot())) {
                closeDialog();
                host.toast(cart ? "购物车已变化，请重新核对后下单" : "订单已更新，请重新核对");
            }
            notice.removeAllViews();
            if (cart) renderCart(changed);
            else renderOrders(false);
        }

        void controls() {
            refreshButton.setText(writing ? "提交中" : loading ? "刷新中" : "刷新");
            enable(refreshButton, !writing && !loading);
            if (cart) {
                enable(submit, !writing && !stale && !loading && portions > 0);
                submit.setText(placing ? "下单中…" : "确认下单");
                note.setEnabled(!placing);
                dishes.setAlpha(writing || stale ? .62f : 1f);
            }
            if (dialog != null) enable(dialog.getButton(AlertDialog.BUTTON_POSITIVE), !loading && !writing && !stale);
        }

        boolean canWrite() {
            if (!active() || writing) return false;
            if (loading || stale) {
                host.toast(loading ? "正在刷新，请稍后再试" : "请先刷新，核对最新内容");
                return false;
            }
            return true;
        }

        void fail(String error, boolean requireRead) {
            String message = clean(error);
            boolean login = message.contains("401") || message.contains("登录");
            boolean forbidden = message.contains("403") || message.contains("权限");
            stale = requireRead || login || forbidden;
            if (stale) closeDialog();
            notice.removeAllViews();
            if (login || forbidden) {
                loaded = false;
                data = new JSONArray();
                if (cart) {
                    basket.setVisibility(View.GONE);
                    checkout.setVisibility(View.GONE);
                    dishes.removeAllViews();
                } else {
                    visible.clear();
                    adapter.notifyDataSetChanged();
                }
                summary.setText(login ? "请重新登录" : "无访问权限");
            } else if (!loaded) summary.setText("暂时无法加载");
            else if (stale) summary.setText("上次刷新 " + synced + " · 数据可能有变化");
            String label = login ? "去登录" : forbidden ? "回首页" : "刷新";
            showMessage(message, label, true, v -> {
                if (!active()) return;
                if (login || forbidden) host.navigate(login ? "login" : "index");
                else load();
            });
        }

        void showMessage(String message, String label, boolean error, View.OnClickListener click) {
            LinearLayout banner = row();
            banner.setBackground(shape(error ? ROSE : WHITE, 16, error ? ROSE : BORDER));
            banner.setPadding(dp(14), dp(12), dp(10), dp(12));
            banner.addView(text(message, 14, error ? RED : MUTED, false), weight());
            banner.addView(action(label, error ? RED : FLAME, error ? WHITE : PEACH, click));
            add(notice, banner, 2, 10);
        }

        void renderCart(boolean changed) {
            portions = sum(data);
            boolean empty = data.length() == 0;
            summary.setText(data.length() + " 道菜  ·  " + synced + " 刷新");
            total.setText("共 " + portions + " 份");
            basket.setVisibility(empty ? View.GONE : View.VISIBLE);
            checkout.setVisibility(empty ? View.GONE : View.VISIBLE);
            if (empty) {
                hideKeyboard();
                showMessage("购物车里还没有菜品", "去点菜", false, v -> host.navigate("index"));
            }
            // Only the rows change. Keep the same EditText, IME composition, selection and scroll.
            if (!changed) return;
            dishes.removeAllViews();
            for (int i = 0; i < data.length(); i++) add(dishes, dish(data.optJSONObject(i), i), 0, 10);
        }

        LinearLayout dish(JSONObject item, int index) {
            long id = item.optLong("recipe_id");
            String name = field(item, "title", "菜品 #" + id);
            int quantity = item.optInt("quantity");
            LinearLayout panel = card(false);
            LinearLayout dish = row();
            int[] colors = {PEACH, MINT, 0xfffff2cb};
            int[] inks = {FLAME, GREEN, 0xff896115};
            TextView number = text(String.format(Locale.CHINA, "%02d", index + 1), 16, inks[index % 3], true);
            number.setGravity(Gravity.CENTER);
            number.setBackground(shape(colors[index % 3], 13, 0));
            number.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            dish.addView(number, new LinearLayout.LayoutParams(dp(44), dp(44)));
            TextView title = text(name, 17, INK, true);
            title.setPadding(dp(12), dp(8), 0, dp(8));
            title.setMinHeight(dp(48));
            title.setGravity(Gravity.CENTER_VERTICAL);
            title.setContentDescription("查看菜谱：" + name);
            title.setBackground(ripple(WHITE, 12));
            title.setOnClickListener(v -> { if (active() && !writing) host.navigate("recipe?id=" + id); });
            dish.addView(title, weight());
            panel.addView(dish);
            LinearLayout tools = row();
            TextView remove = action("删除", RED, WHITE, v -> change(item, 0));
            remove.setContentDescription("删除" + name);
            tools.addView(remove);
            tools.addView(new View(activity), weight());
            TextView minus = action("−", FLAME, PEACH, v -> change(item, quantity - 1));
            TextView plus = action("+", WHITE, FLAME, v -> change(item, quantity + 1));
            minus.setContentDescription("减少一份" + name);
            plus.setContentDescription("增加一份" + name);
            for (TextView step : new TextView[]{minus, plus}) {
                step.setTextSize(22);
                step.setPadding(0, 0, 0, 0);
            }
            enable(plus, quantity < QTY_LIMIT);
            tools.addView(minus);
            TextView value = text(String.valueOf(quantity), 17, INK, true);
            value.setMinWidth(dp(48));
            value.setGravity(Gravity.CENTER);
            value.setContentDescription(name + "，" + quantity + " 份");
            tools.addView(value);
            tools.addView(plus);
            add(panel, tools, 8, 0);
            return panel;
        }

        void change(JSONObject item, int quantity) {
            if (!canWrite() || quantity < 0 || quantity > QTY_LIMIT) return;
            long id = item.optLong("recipe_id");
            Runnable patch = () -> {
                if (!canWrite()) return;
                writing = true;
                controls();
                host.api("PATCH", "/api/cart/" + id, body("quantity", quantity), (result, error) -> {
                    if (!active()) return;
                    writing = false;
                    JSONArray rows = cartItems(result);
                    if (error != null) fail("未能更新数量：" + error, true);
                    else if (valid(rows, true)) accept(rows);
                    else { stale = true; reload = true; }
                    controls();
                    if (reload) load();
                });
            };
            if (quantity > 0) patch.run();
            else ask("删除这道菜？", field(item, "title", "菜品 #" + id) + " × " + item.optInt("quantity"), "删除", RED, patch);
        }

        void confirmCheckout() {
            if (!canWrite() || data.length() == 0) return;
            hideKeyboard();
            String remark = note.getText().toString().trim();
            StringBuilder message = new StringBuilder();
            for (int i = 0; i < data.length(); i++) {
                JSONObject item = data.optJSONObject(i);
                message.append(field(item, "title", "菜品 #" + item.optLong("recipe_id")))
                        .append("  × ").append(item.optInt("quantity")).append('\n');
            }
            if (!remark.isEmpty()) message.append("\n备注：").append(remark);
            ask("核对订单 · 共 " + portions + " 份", message.toString().trim(), "提交订单", FLAME, () -> {
                if (!canWrite()) return;
                placing = writing = true;
                controls();
                // Never replay a POST on timeout, reconnect, rotation or refresh.
                host.api("POST", "/api/orders", body("note", remark), (result, error) -> {
                    if (!active()) return;
                    placing = writing = false;
                    JSONObject order = result instanceof JSONObject ? (JSONObject) result : null;
                    if (error != null || order == null || order.optLong("id") <= 0 || order.optBoolean("local")) {
                        fail("下单未获确认，备注已保留。请先核对我的订单。" + (error == null ? "" : "\n" + error), true);
                        controls();
                        if (reload) load();
                        return;
                    }
                    draft = "";
                    note.setText("");
                    stale = true;
                    controls();
                    host.toast("下单成功 · 订单 #" + order.optLong("id"));
                    host.navigate("orders");
                });
            });
        }

        void renderOrders(boolean reset) {
            int first = Math.max(0, orders.getFirstVisiblePosition());
            View child = orders.getChildAt(0);
            int top = child == null ? 0 : child.getTop();
            int old = first * adapter.columns;
            long anchor = old > 0 && old < visible.size() ? visible.get(old).optLong("id") : 0;
            int selection = -1, located = -1;
            int pending = 0;
            visible.clear();
            for (int i = 0; i < data.length(); i++) {
                JSONObject order = data.optJSONObject(i);
                String state = order.optString("status");
                if ("pending".equals(state)) pending++;
                if (filter != 0 && !STATES[filter].equals(state)) continue;
                long id = order.optLong("id");
                if (target == id) located = visible.size();
                if (anchor == id) selection = visible.size();
                visible.add(order);
            }
            if (!stale) {
                summary.setText((admin ? pending + " 单待确认" : "共 " + data.length() + " 单") + "  ·  " + synced + " 刷新");
                notice.removeAllViews();
                if (visible.isEmpty()) {
                    if (filter != 0) showMessage("暂无" + LABELS[filter] + "的订单", "看全部", false, v -> filters[0].performClick());
                    else if (admin) showMessage("还没有收到订单", "刷新", false, v -> load());
                    else showMessage("还没有订单", "去点菜", false, v -> host.navigate("index"));
                }
            }
            adapter.notifyDataSetChanged();
            if (reset) orders.setSelection(0);
            else if (located >= 0 && !adapter.positioned) {
                orders.setSelection(located / adapter.columns);
                adapter.positioned = true;
            } else if (selection >= 0) orders.setSelectionFromTop(selection / adapter.columns, top);
            if (target > 0 && located < 0 && !adapter.positioned) {
                host.toast("列表中未找到订单 #" + target);
                adapter.positioned = true;
            }
        }

        /** The list inflates visible tickets only, and pairs them on wider screens. */
        final class OrderRows extends BaseAdapter {
            int columns = 1;
            boolean positioned;

            void resize(int width) {
                int desired = width >= dp(680) ? 2 : 1;
                if (columns == desired) return;
                int index = Math.max(0, orders.getFirstVisiblePosition()) * columns;
                columns = desired;
                notifyDataSetChanged();
                if (target > 0 && orders.getChildCount() == 0) {
                    for (int i = 0; i < visible.size(); i++) if (visible.get(i).optLong("id") == target) index = i;
                }
                orders.setSelection(index / columns);
            }

            @Override public int getCount() { return (visible.size() + columns - 1) / columns; }
            @Override public JSONObject getItem(int position) { return visible.get(position * columns); }
            @Override public long getItemId(int position) { return getItem(position).optLong("id"); }
            @Override public View getView(int position, View recycled, ViewGroup parent) {
                LinearLayout line = recycled == null ? row() : (LinearLayout) recycled;
                line.removeAllViews();
                line.setGravity(Gravity.TOP);
                line.setPadding(0, 0, 0, dp(12));
                for (int i = 0; i < columns; i++) {
                    int index = position * columns + i;
                    LinearLayout.LayoutParams params = weight();
                    if (i > 0) params.leftMargin = dp(12);
                    line.addView(index < visible.size() ? ticket(visible.get(index)) : new View(activity), params);
                }
                return line;
            }
        }

        View ticket(JSONObject order) {
            long id = order.optLong("id");
            int state = stateIndex(order.optString("status"));
            JSONArray items = order.optJSONArray("items");
            LinearLayout panel = card(target == id);
            LinearLayout head = row();
            head.addView(text("订单 #" + id, 17, INK, true), weight());
            int tint = state == 1 ? FLAME : state == 2 ? GREEN : RED;
            TextView pill = text(state == 0 ? "未知状态" : LABELS[state], 13, tint, true);
            pill.setBackground(shape(state == 1 ? PEACH : state == 2 ? MINT : ROSE, 14, 0));
            pill.setPadding(dp(11), dp(5), dp(11), dp(5));
            head.addView(pill);
            panel.addView(head);
            if (admin) add(panel, text("点餐人  " + field(order, "username", "未署名"), 15, INK, true), 7, 0);
            String created = date(field(order, "created_at", ""));
            String updated = date(field(order, "updated_at", field(order, "handled_at", "")));
            if (!created.isEmpty()) add(panel, text("下单  " + created, 13, MUTED, false), 5, 0);
            if (!updated.isEmpty()) add(panel, text("更新  " + updated, 13, MUTED, false), 3, 0);
            divider(panel);
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                String name = field(item, "recipe_title", field(item, "title", "菜品 #" + item.optLong("recipe_id")));
                LinearLayout line = row();
                line.addView(text(name, 15, INK, false), weight());
                line.addView(text("  × " + item.optInt("quantity"), 15, INK, true));
                add(panel, line, 2, 3);
            }
            String remark = field(order, "note", "");
            if (!remark.isEmpty()) {
                TextView memo = text("备注  " + remark, 14, INK, false);
                memo.setBackground(shape(FAINT, 10, 0));
                memo.setPadding(dp(10), dp(9), dp(10), dp(9));
                add(panel, memo, 9, 0);
            }
            TextView count = text(items.length() + " 道菜  ·  共 " + sum(items) + " 份", 15, INK, true);
            count.setGravity(Gravity.END);
            add(panel, count, 10, 0);
            if (admin) {
                divider(panel);
                LinearLayout actions = row();
                if (state == 0 || order.optLong("version") <= 0) {
                    actions.addView(text("订单信息不完整，请刷新后处理", 14, RED, false));
                } else if (state == 1) {
                    actions.addView(action("取消订单", RED, ROSE, v -> decide(order, 3)), weight());
                    actions.addView(new View(activity), new LinearLayout.LayoutParams(dp(10), 1));
                    actions.addView(action("确认接单", WHITE, GREEN, v -> decide(order, 2)), weight());
                } else {
                    actions.addView(action("重置为待确认", FLAME, PEACH, v -> decide(order, 1)), weight());
                }
                panel.addView(actions);
            }
            return panel;
        }

        void decide(JSONObject order, int next) {
            if (!canWrite()) return;
            long id = order.optLong("id"), version = order.optLong("version");
            String operation = next == 1 ? "重置为待确认" : next == 2 ? "确认接单" : "取消订单";
            String detail = field(order, "username", "未署名") + " · 共 " + sum(order.optJSONArray("items")) + " 份";
            ask(operation + "？", "订单 #" + id + "\n" + detail, operation, next == 3 ? RED : GREEN, () -> {
                if (!canWrite()) return;
                writing = true;
                controls();
                JSONObject patch = body("version", version);
                put(patch, "status", STATES[next]);
                host.api("PATCH", path + "/" + id + "/status", patch, (result, error) -> {
                    if (!active()) return;
                    writing = false;
                    stale = true;
                    controls();
                    if (error != null) {
                        fail("订单 #" + id + " 未能更新：" + error, true);
                        host.toast("请核对最新订单：" + clean(error));
                    } else host.toast("订单 #" + id + " · " + LABELS[next]);
                    // Never retry a conflicting PATCH with a newer version without confirmation.
                    load();
                });
            });
        }

        String snapshot() { return data.toString(); }

        void ask(String title, String message, String positive, int color, Runnable onConfirm) {
            if (dialog != null || !active()) return;
            dialogKey = snapshot();
            AlertDialog prompt = new AlertDialog.Builder(activity, android.R.style.Theme_Material_Light_Dialog_Alert)
                    .setTitle(title).setMessage(message)
                    .setNegativeButton("返回", null)
                    .setPositiveButton(positive, (d, w) -> {
                        if (active() && dialog == d && dialogKey.equals(snapshot())) {
                            dialog = null;
                            onConfirm.run();
                        }
                    }).create();
            dialog = prompt;
            prompt.setOnDismissListener(d -> { if (dialog == d) dialog = null; });
            prompt.show();
            prompt.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(color);
            prompt.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(MUTED);
        }

        void closeDialog() {
            AlertDialog old = dialog;
            dialog = null;
            if (old != null) old.dismiss();
        }

        void hideKeyboard() {
            if (note == null || !note.hasFocus()) return;
            InputMethodManager ime = activity.getSystemService(InputMethodManager.class);
            if (ime != null) ime.hideSoftInputFromWindow(note.getWindowToken(), 0);
            note.clearFocus();
            root.requestFocus();
        }
    }

    private static JSONArray cartItems(Object value) {
        return value instanceof JSONObject ? ((JSONObject) value).optJSONArray("items") : null;
    }

    private static boolean valid(JSONArray rows, boolean cart) {
        if (rows == null) return false;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) return false;
            if (cart) {
                if (row.optLong("recipe_id") <= 0 || row.optInt("quantity") <= 0 || row.optInt("quantity") > QTY_LIMIT) return false;
            } else {
                JSONArray items = row.optJSONArray("items");
                if (row.optLong("id") <= 0 || items == null) return false;
                for (int j = 0; j < items.length(); j++) {
                    JSONObject item = items.optJSONObject(j);
                    if (item == null || item.optInt("quantity") <= 0) return false;
                }
            }
        }
        return true;
    }

    private static long sum(JSONArray items) {
        long total = 0;
        for (int i = 0; i < items.length(); i++) total += items.optJSONObject(i).optInt("quantity");
        return total;
    }

    private static String field(JSONObject obj, String key, String fallback) {
        String value = obj.isNull(key) ? "" : obj.optString(key).trim();
        return value.isEmpty() ? fallback : value;
    }

    private static String date(String iso) {
        if (iso.isEmpty()) return "";
        try { return DATE.format(OffsetDateTime.parse(iso).atZoneSameInstant(ZoneId.systemDefault())); }
        catch (DateTimeParseException e) {
            try { return DATE.format(LocalDateTime.parse(iso)); }
            catch (DateTimeParseException ignored) { return iso; }
        }
    }

    private static int stateIndex(String status) {
        for (int i = 1; i < STATES.length; i++) if (STATES[i].equals(status)) return i;
        return 0;
    }

    private static JSONObject body(String key, Object value) {
        JSONObject obj = new JSONObject();
        put(obj, key, value);
        return obj;
    }

    private static void put(JSONObject obj, String key, Object value) {
        try { obj.put(key, value); }
        catch (JSONException impossible) { throw new IllegalArgumentException(impossible); }
    }

    private static String clean(String error) {
        if (error == null || error.trim().isEmpty()) return "连接失败，请稍后刷新。";
        String value = error.trim();
        return value.length() > 100 ? value.substring(0, 99) + "…" : value;
    }

    private int dp(int n) { return Math.round(n * activity.getResources().getDisplayMetrics().density); }
    private LinearLayout column() {
        LinearLayout layout = new LinearLayout(activity);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }
    private LinearLayout row() {
        LinearLayout layout = new LinearLayout(activity);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        layout.setBaselineAligned(false);
        return layout;
    }
    private LinearLayout card(boolean highlight) {
        LinearLayout box = column();
        box.setBackground(shape(WHITE, 19, highlight ? FLAME : BORDER));
        box.setPadding(dp(15), dp(14), dp(15), dp(14));
        return box;
    }
    private static LinearLayout.LayoutParams weight() { return new LinearLayout.LayoutParams(0, WRAP, 1); }
    private static LinearLayout.LayoutParams fillSpace() { return new LinearLayout.LayoutParams(FILL, 0, 1); }
    private void add(LinearLayout box, View view, int above, int below) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(FILL, WRAP);
        params.topMargin = dp(above);
        params.bottomMargin = dp(below);
        box.addView(view, params);
    }
    private void divider(LinearLayout panel) {
        View line = new View(activity);
        line.setBackgroundColor(BORDER);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(FILL, Math.max(1, dp(1)));
        p.topMargin = p.bottomMargin = dp(11);
        panel.addView(line, p);
    }
    private TextView text(String label, int size, int color, boolean bold) {
        TextView view = new TextView(activity);
        view.setText(label);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }
    private TextView action(String label, int ink, int bg, View.OnClickListener listener) {
        Button view = new Button(activity, null, android.R.attr.borderlessButtonStyle);
        view.setStateListAnimator(null);
        view.setText(label);
        view.setAllCaps(false);
        view.setTextSize(15);
        view.setTextColor(ink);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setBackground(ripple(bg, 14));
        view.setMinWidth(dp(48));
        view.setMinimumWidth(dp(48));
        view.setMinHeight(dp(48));
        view.setMinimumHeight(dp(48));
        view.setGravity(Gravity.CENTER);
        view.setPadding(dp(14), dp(8), dp(14), dp(8));
        view.setOnClickListener(listener);
        return view;
    }
    private GradientDrawable shape(int fill, int radius, int border) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radius));
        if (border != 0) drawable.setStroke(Math.max(1, dp(1)), border);
        return drawable;
    }
    private RippleDrawable ripple(int fill, int radius) {
        return new RippleDrawable(ColorStateList.valueOf(0x22000000), shape(fill, radius, 0), null);
    }
    private static void enable(View view, boolean yes) {
        view.setEnabled(yes);
        view.setAlpha(yes ? 1f : .5f);
    }
}
