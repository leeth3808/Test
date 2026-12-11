/* 모임 피드용 Firebase 설정.
 * README의 「모임 피드 서버 만들기」를 따라 Firebase 프로젝트를 만든 뒤,
 * 콘솔에 나오는 firebaseConfig 값을 아래 null 자리에 붙여 넣으면 피드가 켜집니다.
 * (이 값은 비밀번호가 아니라 '서버 주소' 같은 공개 정보라 저장소에 올려도 됩니다.
 *  실제 접근 제한은 firestore.rules 보안 규칙이 담당합니다.)
 */
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCzvLGZ84rCFiifZXQrv7g8gp3nQbeAoQQ',
  authDomain: 'fitlog-d8ce2.firebaseapp.com',
  projectId: 'fitlog-d8ce2',
  storageBucket: 'fitlog-d8ce2.firebasestorage.app',
  messagingSenderId: '899231435665',
  appId: '1:899231435665:web:61500c07ecdc88988a6830',
};
