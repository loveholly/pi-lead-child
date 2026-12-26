package app.plc.phone;

import java.net.Socket;
import java.security.*;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.*;
import okhttp3.OkHttpClient;
import okio.ByteString;

/** A private client for exactly one Gateway. Never change the application's default trust store. */
final class DeviceTls {
  static String proof(String id, String secret, String pub, PrivateKey key) throws Exception {
    Signature signature = Signature.getInstance("SHA256withRSA");
    signature.initSign(key);
    signature.update(("plc-device-v1\n" + id + "\n" + secret + "\n" + pub).getBytes("UTF-8"));
    return ByteString.of(signature.sign()).base64();
  }

  static OkHttpClient client(String pin, PrivateKey key, X509Certificate leaf) throws Exception {
    X509TrustManager trust =
        new X509TrustManager() {
          public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
          }

          public void checkClientTrusted(X509Certificate[] chain, String type)
              throws CertificateException {
            throw new CertificateException("server only");
          }

          public void checkServerTrusted(X509Certificate[] chain, String type)
              throws CertificateException {
            try {
              if (chain.length != 2
                  || !ByteString.of(chain[1].getEncoded()).sha256().hex().equals(pin))
                throw new CertificateException("Gateway identity mismatch");
              chain[1].checkValidity();
              KeyStore roots = KeyStore.getInstance(KeyStore.getDefaultType());
              roots.load(null);
              roots.setCertificateEntry("gateway", chain[1]);
              TrustManagerFactory factory =
                  TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
              factory.init(roots);
              ((X509TrustManager) factory.getTrustManagers()[0]).checkServerTrusted(chain, type);
            } catch (Exception e) {
              throw new CertificateException("Gateway identity mismatch", e);
            }
          }
        };
    KeyManager[] keys =
        leaf == null
            ? new KeyManager[0]
            : new KeyManager[] {
              new X509ExtendedKeyManager() {
                public String chooseClientAlias(
                    String[] types, Principal[] issuers, Socket socket) {
                  return "phone";
                }

                public String chooseEngineClientAlias(
                    String[] types, Principal[] issuers, SSLEngine engine) {
                  return "phone";
                }

                public String[] getClientAliases(String type, Principal[] issuers) {
                  return new String[] {"phone"};
                }

                public PrivateKey getPrivateKey(String alias) {
                  return key;
                }

                public X509Certificate[] getCertificateChain(String alias) {
                  return new X509Certificate[] {leaf};
                }

                public String[] getServerAliases(String type, Principal[] issuers) {
                  return null;
                }

                public String chooseServerAlias(String type, Principal[] issuers, Socket socket) {
                  return null;
                }
              }
            };
    SSLContext context = SSLContext.getInstance("TLS");
    context.init(keys, new TrustManager[] {trust}, null);
    // OkHttp retains its normal hostname verification (DNS or IP SAN).
    return new OkHttpClient.Builder()
        .sslSocketFactory(context.getSocketFactory(), trust)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(65, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build();
  }
}
