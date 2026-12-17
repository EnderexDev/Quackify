// Spotify's internal GraphQL API (pathfinder), the one the official clients use for home,
// search, library and the playlist/album/artist pages. The public Web API is rate limited to
// nothing for librespot's shared client id, so this is where the app's data comes from.
//
// Every operation is a persisted query named by a sha256 hash that changes when Spotify ships
// a new web player. A stale hash answers 412: the hashes are then re-read from the current web
// player bundle, saved, and the query is retried once.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use librespot_core::session::Session;
use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::{Mutex, RwLock};
use tokio::task::JoinSet;

const ENDPOINT: &str = "https://api-partner.spotify.com/pathfinder/v2/query";
const WEB_PLAYER: &str = "https://open.spotify.com/";
const CDN: &str = "https://open.spotifycdn.com/cdn/build/web-player/";
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";

// Read from the web player on 19/10/26; used until a 412 says otherwise.
const DEFAULT_HASHES: &[(&str, &str)] = &[
    ("home", "5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1"),
    ("searchDesktop", "eef7cc54888d91bdd6802623477873caa3948ae173a0c34fd86827b267e94c03"),
    ("libraryV3", "390c78e5b951029bad359785e69b07b536a509c581cbcd0aded5e5067f187455"),
    ("fetchPlaylist", "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf"),
    ("getAlbum", "0b6ce3511e1b02e4a40fa95440f992acbe85080eb308af9194322d708fc1914f"),
    ("fetchLibraryTracks", "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240"),
    ("queryArtistOverview", "9f8134ef565e78621f1e1793555bd6633c5ac144ae0f89604ed3ae3f80b3c8e6"),
    // Read on 20/10/26.
    ("areEntitiesInLibrary", "134337999233cc6fdd6b1e6dbf94841409f04a946c5c7b744b09ba0dfe5a85ed"),
    ("addToLibrary", "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148"),
    ("removeFromLibrary", "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148"),
    ("editablePlaylists", "d5c4b8096437dcc2ac9528c91dfcd299e35b747cda2f8f75d28f41f49c5092ba"),
    ("addToPlaylist", "b907ad6b088d5bf7680fa81198996d58398c2d55dfcdf59fcc959e0be98a418a"),
    ("removeFromPlaylist", "b907ad6b088d5bf7680fa81198996d58398c2d55dfcdf59fcc959e0be98a418a"),
    ("moveItemsInPlaylist", "b907ad6b088d5bf7680fa81198996d58398c2d55dfcdf59fcc959e0be98a418a"),
    ("queryNpvArtist", "e1ae46a21911a3075c1aa29bf09a6c60f9a45b6a2b1132429f10ad06c299b5d7"),
    ("homeSection", "5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1"),
    ("browseAll", "dbd8b55e09a58afc52eab438bc228ba28fd72ac2f2148c6c26354980e4579001"),
    ("browsePage", "f5c4e6d668f5716464a231c1cc8b22c1cbf6ad68b09929fd7de813a30581298b"),
    ("browseSection", "b13c1cccbfcb6947753c2613411b3566485c21fd5f36d80a80bb64be61ba2d51"),
    ("queryArtistDiscographyAll", "5e07d323febb57b4a56a42abbf781490e58764aa45feb6e3dc0591564fc56599"),
    ("queryArtistRelated", "3d031d6cb22a2aa7c8d203d49b49df731f58b1e2799cc38d9876d58771aa66f3"),
    ("recentSearches", "ece96d7b82c820fb9938dd1df50dee3e53737d808c3883e3d01c467c423601b0"),
    ("saveRecentSearches", "ece96d7b82c820fb9938dd1df50dee3e53737d808c3883e3d01c467c423601b0"),
    ("removeRecentSearches", "ece96d7b82c820fb9938dd1df50dee3e53737d808c3883e3d01c467c423601b0"),
    ("queryShowMetadataV2", "b475447846f37cc426add800b995a7859c169c53c72b62de6338c0c40a5dacea"),
    ("queryPodcastEpisodes", "3539d746cf882f3909660de40b4ef472b3f5893a0761d617c282541de5d412c5"),
    ("getEpisodeOrChapter", "5f77db47e5a2ce6680330bb61317aa09e17ddd1d189513cb218e7cd3e43288be"),
    ("queryTrackCreditsGroupedModal", "f135fb9be58a72d041ab5d214d817021a272405d883860468e2627afb01a3ca9"),
    ("searchTracks", "b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751"),
    ("searchArtists", "7bf95d754fdbe32c8b161fbbe54d1ae50974900df4dce4c8f1afcbcad153224d"),
    ("searchAlbums", "202cb3305e31e5a0767ba7925f28bd728cf8f8b0217e6da43909056071cd70e9"),
    ("searchPlaylists", "d520014e748f9ea44f7707d8df1819867ac1205e8b7f3e28f22fe5fc858921b1"),
    ("searchPodcasts", "0195d9f61b43606d490bca64c3456e3593528cea6cc05c7e822c7c42beed0f4e"),
    ("searchEpisodes", "dbc56e15e7c1254f11d499e8647343bbf28a5594e14a8f5c8b1e7eee67a55740"),
    ("searchUsers", "8f358dd82e62f61dd4ceaa9f8cd0889e644c9b707f1b724fbfb356a757cb7e5a"),
    ("userTopContent", "61b7353d3625780022dbc63d459eb64cd609e7e5e2a820f9160d65030efe2e15"),
    ("isFollowingUsers", "c00e0cb6c7766e7230fc256cf4fe07aec63b53d1160a323940fce7b664e95596"),
    ("followUsers", "c00e0cb6c7766e7230fc256cf4fe07aec63b53d1160a323940fce7b664e95596"),
    ("unfollowUsers", "c00e0cb6c7766e7230fc256cf4fe07aec63b53d1160a323940fce7b664e95596"),
    ("pinLibraryItem", "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148"),
    ("unpinLibraryItem", "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148"),
];

/// The lazily loaded chunks that hold operations the app uses (search, genre pages, artist,
/// profile, and the dialogs, where song credits are).
const ROUTE_WORDS: &[&str] = &["search", "browse", "routes-artist", "root-dialogs", "routes-profile"];

pub struct Pathfinder {
    http: reqwest::Client,
    hashes: RwLock<HashMap<String, String>>,
    // One refresh at a time; a query that waited on it just retries with the new hashes.
    refreshing: Mutex<()>,
    file: Option<PathBuf>,
}

impl Pathfinder {
    pub fn new(file: Option<PathBuf>) -> Self {
        let mut hashes: HashMap<String, String> = DEFAULT_HASHES
            .iter()
            .map(|(op, hash)| (op.to_string(), hash.to_string()))
            .collect();
        if let Some(saved) = file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
        {
            hashes.extend(saved);
        }
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            hashes: RwLock::new(hashes),
            refreshing: Mutex::new(()),
            file,
        }
    }

    /// `locale` ("pt-BR") goes in Accept-Language, as the web player sends it: the Home section
    /// titles and other text Spotify writes come back in that language.
    pub async fn query(&self, session: &Session, op: &str, variables: Value, locale: Option<&str>) -> Result<Value, String> {
        if !valid_op(op) {
            return Err(format!("invalid operation name: {op}"));
        }
        let locale = locale.filter(|l| valid_locale(l));
        // An operation this build does not know yet may exist in the live web player.
        let hash = match self.hash(op).await {
            Ok(h) => h,
            Err(_) => {
                self.refresh("", op).await?;
                self.hash(op).await?
            }
        };
        match self.send(session, op, &hash, &variables, locale).await? {
            Sent::Ok(v) => Ok(v),
            Sent::StaleHash => {
                self.refresh(&hash, op).await?;
                let hash = self.hash(op).await?;
                match self.send(session, op, &hash, &variables, locale).await? {
                    Sent::Ok(v) => Ok(v),
                    Sent::StaleHash => Err(format!("{op}: Spotify rejected the current hash too")),
                }
            }
        }
    }

    async fn hash(&self, op: &str) -> Result<String, String> {
        self.hashes
            .read()
            .await
            .get(op)
            .cloned()
            .ok_or_else(|| format!("unknown operation {op}"))
    }

    async fn send(
        &self,
        session: &Session,
        op: &str,
        hash: &str,
        variables: &Value,
        locale: Option<&str>,
    ) -> Result<Sent, String> {
        let token = session
            .login5()
            .auth_token()
            .await
            .map_err(|e| format!("token: {e}"))?;
        let mut req = self
            .http
            .post(ENDPOINT)
            .bearer_auth(token.access_token)
            .header("app-platform", "WebPlayer");
        if let Some(locale) = locale.filter(|l| !l.is_empty()) {
            req = req.header("accept-language", locale);
        }
        let res = req
            .json(&json!({
                "variables": variables,
                "operationName": op,
                "extensions": { "persistedQuery": { "version": 1, "sha256Hash": hash } },
            }))
            .send()
            .await
            .map_err(|e| format!("{op}: {e}"))?;
        let status = res.status();
        if status.as_u16() == 412 {
            return Ok(Sent::StaleHash);
        }
        let mut body: Value = res.json().await.map_err(|e| format!("{op}: {status}: {e}"))?;
        if !status.is_success() {
            return Err(format!("{op}: {status}"));
        }
        if body["data"].is_null() {
            return Err(format!("{op}: {}", body["errors"]));
        }
        Ok(Sent::Ok(body["data"].take()))
    }

    /// Re-reads every operation hash from the live web player. `stale` is the hash that just
    /// failed: if another query already replaced it, there is nothing left to do.
    async fn refresh(&self, stale: &str, op: &str) -> Result<(), String> {
        let _guard = self.refreshing.lock().await;
        if self.hash(op).await.is_ok_and(|h| h != stale) {
            return Ok(());
        }
        let found = self.read_web_player().await?;
        if !found.contains_key(op) {
            return Err(format!("{op}: not found in the current web player"));
        }
        let serialized = {
            let mut hashes = self.hashes.write().await;
            hashes.extend(found);
            self.file.as_ref().and_then(|_| serde_json::to_string_pretty(&*hashes).ok())
        };
        if let (Some(file), Some(json)) = (self.file.clone(), serialized) {
            let _ = tokio::task::spawn_blocking(move || {
                let tmp = file.with_extension("json.tmp");
                if std::fs::write(&tmp, json).is_ok() {
                    let _ = std::fs::rename(&tmp, &file);
                }
            })
            .await;
        }
        Ok(())
    }

    async fn read_web_player(&self) -> Result<HashMap<String, String>, String> {
        let fetch_text = |client: reqwest::Client, url: String| async move {
            client
                .get(&url)
                .header("user-agent", USER_AGENT)
                .send()
                .await
                .and_then(|r| r.error_for_status())
                .map_err(|e| format!("{url}: {e}"))?
                .text()
                .await
                .map_err(|e| format!("{url}: {e}"))
        };
        let page = fetch_text(self.http.clone(), WEB_PLAYER.to_string()).await?;
        static MAIN_RE: OnceLock<Regex> = OnceLock::new();
        let main = MAIN_RE
            .get_or_init(|| Regex::new(r"web-player/(web-player\.[0-9a-f]+\.js)").unwrap())
            .captures(&page)
            .map(|c| c[1].to_string())
            .ok_or("web player bundle not found")?;
        let bundle = fetch_text(self.http.clone(), format!("{CDN}{main}")).await?;
        let mut hashes = extract_hashes(&bundle);
        let chunks: std::collections::BTreeSet<String> =
            ROUTE_WORDS.iter().flat_map(|w| route_chunks(&bundle, w)).collect();
        let mut set = JoinSet::new();
        for chunk in chunks {
            let client = self.http.clone();
            set.spawn(async move { fetch_text(client, format!("{CDN}{chunk}")).await });
        }
        while let Some(joined) = set.join_next().await {
            if let Ok(Ok(js)) = joined {
                hashes.extend(extract_hashes(&js));
            }
        }
        Ok(hashes)
    }
}

fn valid_op(op: &str) -> bool {
    !op.is_empty() && op.len() <= 80 && op.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn valid_locale(locale: &str) -> bool {
    !locale.is_empty()
        && locale.len() <= 32
        && locale.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ',' | ';' | '=' | '.' | ' '))
}

enum Sent {
    Ok(Value),
    StaleHash,
}

fn extract_hashes(js: &str) -> HashMap<String, String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#""(\w+)","(?:query|mutation)","([0-9a-f]{64})""#).unwrap())
        .captures_iter(js)
        .map(|c| (c[1].to_string(), c[2].to_string()))
        .collect()
}

/// File names of the webpack chunks whose name contains `word`, from the bundle's two maps
/// (`id:"name"` and `id:"contenthash"`), built in two linear passes instead of a regex per chunk.
fn route_chunks(bundle: &str, word: &str) -> Vec<String> {
    static NAMES_RE: OnceLock<Regex> = OnceLock::new();
    static HASHES_RE: OnceLock<Regex> = OnceLock::new();
    let names_re = NAMES_RE.get_or_init(|| Regex::new(r#"[{,](\d+):"([\w-]+)""#).unwrap());
    let hashes_re = HASHES_RE.get_or_init(|| Regex::new(r#"[{,](\d+):"([0-9a-f]{8})""#).unwrap());
    let mut hash_by_id: HashMap<&str, &str> = HashMap::new();
    for c in hashes_re.captures_iter(bundle) {
        if let (Some(id), Some(hash)) = (c.get(1), c.get(2)) {
            hash_by_id.entry(id.as_str()).or_insert(hash.as_str());
        }
    }
    let mut out = vec![];
    for c in names_re.captures_iter(bundle) {
        let (id, name) = (&c[1], &c[2]);
        if !name.contains(word) || name.chars().all(|ch| ch.is_ascii_hexdigit()) {
            continue;
        }
        if let Some(h) = hash_by_id.get(id) {
            out.push(format!("{name}.{h}.js"));
        }
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_operation_hashes() {
        let js = r#"x=new i.l("home","query","5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1",null),y=new i.l("addToLibrary","mutation","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",null)"#;
        let h = extract_hashes(js);
        assert_eq!(h["home"], DEFAULT_HASHES[0].1);
        assert_eq!(h["addToLibrary"].len(), 64);
    }

    /// Network: `cargo test --lib -- --ignored live_web_player`.
    #[tokio::test]
    #[ignore]
    async fn live_web_player_has_every_operation_the_app_uses() {
        let found = Pathfinder::new(None).read_web_player().await.unwrap();
        for (op, _) in DEFAULT_HASHES {
            assert!(found.contains_key(*op), "{op} missing from the live web player");
        }
    }

    #[test]
    fn finds_the_search_route_chunk() {
        let bundle = r#"u.u=e=>""+(({4146:"xpui-routes-your-library-x",4406:"xpui-routes-search",2706:"xpui-routes-recent-searches"})[e]||e)+"."+({4146:"b05b8bc0",4406:"0bd78592",2706:"90a401e7",9999:"12345678"})[e]+".js""#;
        assert_eq!(
            route_chunks(bundle, "search"),
            vec!["xpui-routes-recent-searches.90a401e7.js", "xpui-routes-search.0bd78592.js"]
        );
    }

    #[test]
    fn validates_op_and_locale() {
        assert!(valid_op("home"));
        assert!(valid_op("queryShowMetadataV2"));
        assert!(!valid_op(""));
        assert!(!valid_op("../evil"));
        assert!(!valid_op("home\r\nX-Inject: 1"));
        assert!(valid_locale("pt-BR"));
        assert!(valid_locale("en-US,en;q=0.9"));
        assert!(!valid_locale("pt-BR\r\nX-Bad: 1"));
    }
}
