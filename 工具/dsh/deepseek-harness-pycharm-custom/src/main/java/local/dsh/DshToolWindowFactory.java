package local.dsh;

import com.intellij.openapi.Disposable;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.fileChooser.FileChooser;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.util.Disposer;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowFactory;
import com.intellij.ui.content.ContentFactory;
import com.intellij.ui.jcef.JBCefApp;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.ui.jcef.JBCefJSQuery;
import com.intellij.openapi.fileEditor.OpenFileDescriptor;
import com.intellij.openapi.vfs.LocalFileSystem;
import org.cef.browser.CefBrowser;
import org.cef.browser.CefFrame;
import org.cef.handler.CefLoadHandlerAdapter;
import com.google.gson.Gson;
import org.jetbrains.annotations.NotNull;
import javax.swing.*;
import java.awt.*;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;

public final class DshToolWindowFactory implements ToolWindowFactory {
  @Override public void createToolWindowContent(@NotNull Project project, @NotNull ToolWindow toolWindow) {
    if (!JBCefApp.isSupported()) {
      toolWindow.getContentManager().addContent(ContentFactory.getInstance().createContent(new JLabel("当前 PyCharm 运行环境不支持 JCEF"), "", false));
      return;
    }
    Panel panel = new Panel(project);
    var content = ContentFactory.getInstance().createContent(panel.ui, "", false);
    Disposer.register(content, panel);
    toolWindow.getContentManager().addContent(content);
  }
  private static final class Panel implements Disposable {
    final Project project;
    final JPanel ui = new JPanel(new BorderLayout());
    final JBCefBrowser browser = new JBCefBrowser();
    final JLabel status = new JLabel("正在连接共享 DSH…");
    final Gson gson = new Gson();
    final JBCefJSQuery query = JBCefJSQuery.create((com.intellij.ui.jcef.JBCefBrowserBase) browser);
    volatile boolean disposed;
    volatile String url;
    volatile boolean connected;
    Panel(Project project) {
      this.project = project;
      JPanel bar = new JPanel(new FlowLayout(FlowLayout.LEFT));
      JButton select = new JButton("添加文件引用");
      JButton selection = new JButton("添加编辑器选区");
      JButton refresh = new JButton("刷新");
      JButton restart = new JButton("启动/重启 DSH");
      selection.addActionListener(e -> addSelection());
      select.addActionListener(e -> addFiles());
      refresh.addActionListener(e -> connectSharedDsh());
      restart.addActionListener(e -> connectSharedDsh(true));
      bar.add(select); bar.add(selection); bar.add(refresh); bar.add(restart); bar.add(status);
      ui.add(bar, BorderLayout.NORTH); ui.add(browser.getComponent(), BorderLayout.CENTER);
      query.addHandler(value -> {
        try {
          if (value.startsWith("file:")) {
            String raw = value.substring(5);
            Path base = Paths.get(project.getBasePath());
            Path candidate = Paths.get(raw);
            if (!candidate.isAbsolute()) candidate = base.resolve(candidate);
            if (!ReferenceRules.withinProject(base, candidate)) return null;
            String path = candidate.toAbsolutePath().normalize().toString();
            ApplicationManager.getApplication().invokeLater(() -> {
              VirtualFile file = LocalFileSystem.getInstance().findFileByPath(path.replace('\\', '/'));
              if (file != null && !file.isDirectory()) new OpenFileDescriptor(project, file).navigate(true);
            });
          } else if (value.startsWith("error:")) setStatus(value.substring(6));
          else if (value.startsWith("ok:")) setStatus(value.substring(3));
        } catch (Exception ex) { setStatus("操作失败：" + ex.getMessage()); }
        return null;
      });
      browser.getJBCefClient().getCefClient().addLoadHandler(new CefLoadHandlerAdapter() {
        @Override public void onLoadEnd(CefBrowser b, CefFrame frame, int httpStatusCode) {
          if (!frame.isMain() || !DshConnectionRules.isSharedOrigin(b.getURL())) return;
          if (httpStatusCode == 401) {
            connected = false;
            url = null;
            setStatus("DSH 自动认证失败，点击刷新重试");
            b.executeJavaScript("document.body.textContent='DSH 自动认证失败，请点击“刷新”重试。';", b.getURL(), 0);
            return;
          }
          if (httpStatusCode < 200 || httpStatusCode >= 400) {
            connected = false;
            url = null;
            setStatus("共享 DSH 返回 HTTP " + httpStatusCode);
            return;
          }
          connected = true;
          url = DshConnectionRules.SHARED_URL;
          setStatus("已连接共享 DSH");
          String callback = query.inject("message");
          String base = project.getBasePath() == null ? "" : project.getBasePath();
          String js = "(function(){const u=new URL(location.href);if(u.searchParams.has('token')){u.searchParams.delete('token');history.replaceState(null,document.title,u.pathname+u.search+u.hash);}const notify=(message)=>{" + callback + "};" +
            "if(!window.__dshIdeaBound){window.__dshIdeaBound=true;window.addEventListener('message',e=>{let d=e.data;if(e.source!==window||!d||d.source!=='dsh-vscode-bridge'||d.type!=='plugin-response')return;if(!d.ok)notify('error:'+String(d.error||'引用插入失败'));else if(d.result&&d.result.inserted<d.result.total)notify('error:部分引用插入失败');else notify('ok:引用已加入草稿');});" +
            "document.addEventListener('click',e=>{let b=e.target.closest('button[class*=fileMention]');if(!b||!b.title||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;e.preventDefault();e.stopImmediatePropagation();notify('file:'+b.title);},true);}" +
            "fetch('/api/workspace/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'idea-'+Date.now(),method:'workspace/create',payload:{args:{request:{path:" + gson.toJson(base) + "}}}})}).catch(()=>{});})();";
          b.executeJavaScript(js, b.getURL(), 0);
        }
      });
      connectSharedDsh();
    }
    void connectSharedDsh() {
      connectSharedDsh(false);
    }
    void connectSharedDsh(boolean restart) {
      connected = false;
      url = null;
      setStatus("正在自动认证并连接共享 DSH…");
      ApplicationManager.getApplication().executeOnPooledThread(() -> {
        try {
          String authUrl = restart ? DshSharedManagerClient.restartSession(project.getBasePath()) : DshSharedManagerClient.openSession(project.getBasePath());
          ApplicationManager.getApplication().invokeLater(() -> {
            if (!disposed) {
              url = DshConnectionRules.SHARED_URL;
              browser.loadURL(authUrl);
            }
          });
        } catch (Exception ex) {
          setStatus("共享 DSH 连接失败：" + ex.getMessage());
        }
      });
    }
    void setStatus(String text) { ApplicationManager.getApplication().invokeLater(() -> { if (!disposed) status.setText(text); }); }
    void addFiles() {
      if (!connected) { Messages.showWarningDialog(project, "DSH 尚未连接。请检查 3080 服务或粘贴认证链接。", "DeepSeek Harness"); return; }
      VirtualFile[] files = FileChooser.chooseFiles(FileChooserDescriptorFactory.createMultipleFilesNoJarsDescriptor(), project, null);
      if (files.length == 0) return;
      java.util.List<Map<String,Object>> refs = new ArrayList<>();
      for (VirtualFile file : files) refs.add(Map.of("filePath", file.getPath()));
      sendReferences(refs);
    }
    void addSelection() {
      if (!connected) { Messages.showWarningDialog(project, "DSH 尚未连接。请检查 3080 服务或粘贴认证链接。", "DeepSeek Harness"); return; }
      Editor editor = FileEditorManager.getInstance(project).getSelectedTextEditor();
      if (editor == null || !editor.getSelectionModel().hasSelection()) { Messages.showWarningDialog(project, "请先在编辑器中选中代码。", "DeepSeek Harness"); return; }
      VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
      if (file == null) { Messages.showWarningDialog(project, "请先保存文件。", "DeepSeek Harness"); return; }
      int start = editor.getSelectionModel().getSelectionStart();
      int end = editor.getSelectionModel().getSelectionEnd();
      int startLine = editor.getDocument().getLineNumber(start) + 1;
      int endLine = ReferenceRules.endLine(start, end, editor.getDocument().getText());
      sendReferences(java.util.List.of(Map.of("filePath", file.getPath(), "startLine", startLine, "endLine", endLine)));
    }
    void sendReferences(java.util.List<Map<String,Object>> refs) {
      Map<String,Object> msg = new LinkedHashMap<>();
      msg.put("source", "dsh-vscode-host"); msg.put("type", "plugin-request");
      msg.put("requestId", UUID.randomUUID().toString()); msg.put("pluginId", "dsh-vscode-bridge");
      msg.put("method", "insertReferences"); msg.put("payload", Map.of("references", refs));
      browser.getCefBrowser().executeJavaScript("window.postMessage(" + gson.toJson(msg) + ", window.location.origin);", url, 0);
    }
    @Override public void dispose() { disposed = true; connected = false; Disposer.dispose(query); Disposer.dispose(browser); }
  }
}
