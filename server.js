const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// PostgreSQL 연결
// const { Pool } = require('pg');
// require('dotenv').config();

// 연결 문자열 파싱
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error('❌ DATABASE_URL 환경변수가 설정되지 않았습니다!');
  process.exit(1);
}

console.log('📡 데이터베이스 연결 시도 중...');
console.log('연결 문자열 확인:', connectionString.substring(0, 30) + '...');

const pool = new Pool({
  connectionString: connectionString,
  ssl: {
    rejectUnauthorized: false
  },
  // 추가 옵션으로 연결 안정성 향상
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

// 연결 테스트 (더 자세한 에러 출력)
pool.query('SELECT NOW()', (err, res) => {
  if (err) {
    console.error('❌ DB 연결 실패!');
    console.error('에러 코드:', err.code);
    console.error('에러 메시지:', err.message);
    console.error('전체 에러:', err);
  } else {
    console.log('✅ DB 연결 성공!');
    console.log('현재 시간:', res.rows[0].now);
  }
});

// 연결 풀 에러 핸들러
pool.on('error', (err, client) => {
  console.error('❌ 예상치 못한 DB 오류:', err);
});

// 헬스 체크
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Telegram Game API Server' });
});

// 1. 점수 저장
app.post('/api/save-score', async (req, res) => {
  try {
    const { telegramId, username, score } = req.body;
    
    if (!telegramId || !score) {
      return res.status(400).json({ error: '필수 정보가 없습니다' });
    }
    
    // 최고 점수 업데이트
    await pool.query(
      `INSERT INTO user_scores (telegram_id, username, best_score, last_played) 
       VALUES ($1, $2, $3, NOW()) 
       ON CONFLICT (telegram_id) 
       DO UPDATE SET 
         best_score = GREATEST(user_scores.best_score, $3),
         username = $2,
         last_played = NOW()`,
      [telegramId, username, score]
    );
    
    // 주간 점수 기록
    await pool.query(
      `INSERT INTO weekly_scores (telegram_id, username, score) 
       VALUES ($1, $2, $3)`,
      [telegramId, username, score]
    );
    
    res.json({ success: true, message: '점수가 저장되었습니다' });
  } catch (error) {
    console.error('점수 저장 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 2. 전체 리더보드
app.get('/api/leaderboard', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
         telegram_id, 
         username, 
         best_score,
         RANK() OVER (ORDER BY best_score DESC) as rank
       FROM user_scores 
       ORDER BY best_score DESC 
       LIMIT 100`
    );
    
    res.json({ leaderboard: result.rows });
  } catch (error) {
    console.error('리더보드 조회 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 3. 주간 리더보드
app.get('/api/weekly-leaderboard', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT 
         telegram_id, 
         username, 
         MAX(score) as best_weekly_score,
         COUNT(*) as games_played,
         RANK() OVER (ORDER BY MAX(score) DESC) as rank
       FROM weekly_scores 
       WHERE played_at >= NOW() - INTERVAL '7 days'
       GROUP BY telegram_id, username
       ORDER BY best_weekly_score DESC 
       LIMIT 100`
    );
    
    res.json({ leaderboard: result.rows });
  } catch (error) {
    console.error('주간 리더보드 조회 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 4. 주간 우승자 확인
app.get('/api/weekly-winner', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT telegram_id, username, MAX(score) as best_score
       FROM weekly_scores 
       WHERE played_at >= NOW() - INTERVAL '7 days'
       GROUP BY telegram_id, username
       ORDER BY best_score DESC 
       LIMIT 1`
    );
    
    if (result.rows.length > 0) {
      const winner = result.rows[0];
      
      // 행운의 휠 권한 부여
      await pool.query(
        `INSERT INTO lucky_wheel_tokens (telegram_id, username) 
         VALUES ($1, $2)`,
        [winner.telegram_id, winner.username]
      );
      
      res.json({ winner: winner });
    } else {
      res.json({ message: '이번 주 참가자가 없습니다' });
    }
  } catch (error) {
    console.error('주간 우승자 확인 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 5. 행운의 휠 권한 확인
app.post('/api/check-wheel-token', async (req, res) => {
  try {
    const { telegramId } = req.body;
    
    const result = await pool.query(
      `SELECT * FROM lucky_wheel_tokens 
       WHERE telegram_id = $1 AND used = FALSE 
       ORDER BY earned_date DESC LIMIT 1`,
      [telegramId]
    );
    
    res.json({ 
      hasToken: result.rows.length > 0,
      token: result.rows.length > 0 ? result.rows[0] : null
    });
  } catch (error) {
    console.error('휠 권한 확인 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 6. 행운의 휠 돌리기
app.post('/api/spin-wheel', async (req, res) => {
  try {
    const { telegramId, username } = req.body;
    
    // 권한 확인
    const tokenResult = await pool.query(
      `SELECT * FROM lucky_wheel_tokens 
       WHERE telegram_id = $1 AND used = FALSE 
       ORDER BY earned_date DESC LIMIT 1`,
      [telegramId]
    );
    
    if (tokenResult.rows.length === 0) {
      return res.status(403).json({ error: '행운의 휠 권한이 없습니다' });
    }
    
    // 보상 결정
    const rewards = [
      { name: '0.01 ETH', value: 0.01, probability: 0.05 },
      { name: '0.005 ETH', value: 0.005, probability: 0.10 },
      { name: '0.002 ETH', value: 0.002, probability: 0.20 },
      { name: '0.001 ETH', value: 0.001, probability: 0.30 },
      { name: '0.0005 ETH', value: 0.0005, probability: 0.35 }
    ];
    
    const random = Math.random();
    let cumulative = 0;
    let selectedReward = rewards[rewards.length - 1];
    
    for (const reward of rewards) {
      cumulative += reward.probability;
      if (random <= cumulative) {
        selectedReward = reward;
        break;
      }
    }
    
    // 권한 사용 처리
    await pool.query(
      `UPDATE lucky_wheel_tokens 
       SET used = TRUE, used_date = NOW() 
       WHERE id = $1`,
      [tokenResult.rows[0].id]
    );
    
    // 보상 대기열에 추가
    await pool.query(
      `INSERT INTO pending_rewards 
       (telegram_id, username, reward_name, reward_value, status) 
       VALUES ($1, $2, $3, $4, 'pending')`,
      [telegramId, username, selectedReward.name, selectedReward.value]
    );
    
    res.json({ 
      success: true,
      reward: selectedReward,
      message: '보상이 신청되었습니다. 관리자 승인 후 지급됩니다.'
    });
  } catch (error) {
    console.error('휠 돌리기 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 7. 관리자: 대기 중인 보상 목록
app.get('/api/admin/pending-rewards', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM pending_rewards 
       WHERE status = 'pending' 
       ORDER BY created_at DESC`
    );
    
    res.json({ rewards: result.rows });
  } catch (error) {
    console.error('보상 목록 조회 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

// 8. 관리자: 보상 승인
app.post('/api/admin/approve-reward', async (req, res) => {
  try {
    const { rewardId, txHash, adminNote } = req.body;
    
    await pool.query(
      `UPDATE pending_rewards 
       SET status = 'approved', approved_at = NOW(), tx_hash = $1, admin_note = $2 
       WHERE id = $3`,
      [txHash, adminNote, rewardId]
    );
    
    res.json({ success: true, message: '보상이 승인되었습니다' });
  } catch (error) {
    console.error('보상 승인 오류:', error);
    res.status(500).json({ error: '서버 오류' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 서버가 포트 ${PORT}에서 실행 중입니다`);
});