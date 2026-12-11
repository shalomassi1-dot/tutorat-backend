require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// Client Supabase avec la clé service_role (accès total, jamais exposée côté client)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Middleware
// ⚠️ On autorise votre futur site GitHub Pages et le local pour tester
app.use(cors({
  origin: ['http://localhost:5500', 'http://127.0.0.1:5500', 'https://VOTRE_NOM.github.io']
}));
app.use(express.json());

// Middleware d'authentification admin
function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== process.env.ADMIN_SECRET_TOKEN) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }
  next();
}

// ============ ROUTES PUBLIQUES ============

// Lister les tuteurs avec leurs matières
app.get('/api/tuteurs', async (req, res) => {
  const { data, error } = await supabase
    .from('tuteurs')
    .select(`
      id, nom_complet, niveau,
      tuteur_matieres ( matiere_id, matieres ( id, nom ) )
    `);

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Lister les matières
app.get('/api/matieres', async (req, res) => {
  const { data, error } = await supabase.from('matieres').select('*');
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Soumettre une évaluation anonyme
app.post('/api/evaluations', async (req, res) => {
  const {
    tuteur_id, matiere_id, evaluateur_id,
    note_clarte, note_courtoisie, note_pedagogie, commentaire
  } = req.body;

  // Validation basique
  if (!tuteur_id || !matiere_id || !evaluateur_id ||
      !note_clarte || !note_courtoisie || !note_pedagogie) {
    return res.status(400).json({ error: 'Champs manquants.' });
  }

  // Hacher l'identifiant anonyme pour ne jamais stocker l'ID brut
  const evaluateur_hash = crypto
    .createHash('sha256')
    .update(evaluateur_id)
    .digest('hex');

  const { error } = await supabase.from('evaluations').insert({
    tuteur_id,
    matiere_id,
    evaluateur_hash,
    note_clarte,
    note_courtoisie,
    note_pedagogie,
    commentaire: commentaire?.trim() || null
  });

  if (error) {
    // Gérer le doublon (contrainte UNIQUE)
    if (error.code === '23505') {
      return res.status(409).json({
        error: 'Vous avez déjà évalué ce tuteur pour cette matière.'
      });
    }
    return res.status(500).json({ error: error.message });
  }

  res.status(201).json({ message: 'Évaluation enregistrée.' });
});

// ============ ROUTES ADMIN (protégées) ============

// Ajouter un tuteur
app.post('/api/admin/tuteurs', requireAdmin, async (req, res) => {
  const { nom_complet, niveau, matieres } = req.body;

  if (!nom_complet || !niveau || !matieres?.length) {
    return res.status(400).json({ error: 'Données incomplètes.' });
  }

  // Insérer le tuteur
  const { data: tuteur, error: errTuteur } = await supabase
    .from('tuteurs')
    .insert({ nom_complet, niveau })
    .select()
    .single();

  if (errTuteur) return res.status(500).json({ error: errTuteur.message });

  // Insérer les liaisons avec les matières
  const liaisons = matieres.map(matiere_id => ({
    tuteur_id: tuteur.id,
    matiere_id
  }));

  const { error: errLiaisons } = await supabase
    .from('tuteur_matieres')
    .insert(liaisons);

  if (errLiaisons) return res.status(500).json({ error: errLiaisons.message });

  res.status(201).json(tuteur);
});

// Supprimer un tuteur
app.delete('/api/admin/tuteurs/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase
    .from('tuteurs')
    .delete()
    .eq('id', req.params.id);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'Tuteur supprimé.' });
});

// Récupérer les résultats (moyennes par tuteur/matière)
app.get('/api/admin/resultats', requireAdmin, async (req, res) => {
  // Récupérer toutes les évaluations avec les infos du tuteur et de la matière
  const { data, error } = await supabase
    .from('evaluations')
    .select(`
      tuteur_id, matiere_id,
      note_clarte, note_courtoisie, note_pedagogie,
      tuteurs ( nom_complet, niveau ),
      matieres ( nom )
    `);

  if (error) return res.status(500).json({ error: error.message });

  // Calculer les moyennes côté serveur (plus simple à faire en JS qu'en SQL)
  const groups = {};
  data.forEach(e => {
    const key = `${e.tuteur_id}_${e.matiere_id}`;
    if (!groups[key]) {
      groups[key] = {
        tuteur: e.tuteurs.nom_complet,
        niveau: e.tuteurs.niveau,
        matiere: e.matieres.nom,
        notes: { clarte: [], courtoisie: [], pedagogie: [] }
      };
    }
    groups[key].notes.clarte.push(e.note_clarte);
    groups[key].notes.courtoisie.push(e.note_courtoisie);
    groups[key].notes.pedagogie.push(e.note_pedagogie);
  });

  const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;

  const resultats = Object.values(groups).map(g => ({
    tuteur: g.tuteur,
    niveau: g.niveau,
    matiere: g.matiere,
    nombre_avis: g.notes.clarte.length,
    moyenne_clarte: avg(g.notes.clarte).toFixed(2),
    moyenne_courtoisie: avg(g.notes.courtoisie).toFixed(2),
    moyenne_pedagogie: avg(g.notes.pedagogie).toFixed(2),
    moyenne_generale: (
      (avg(g.notes.clarte) + avg(g.notes.courtoisie) + avg(g.notes.pedagogie)) / 3
    ).toFixed(2)
  }));

  res.json(resultats);
});

// Récupérer tous les commentaires
app.get('/api/admin/commentaires', requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('evaluations')
    .select(`
      commentaire, date_evaluation,
      note_clarte, note_courtoisie, note_pedagogie,
      tuteurs ( nom_complet ),
      matieres ( nom )
    `)
    .not('commentaire', 'is', null)
    .order('date_evaluation', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Démarrer le serveur
app.listen(PORT, () => {
  console.log(`Backend démarré sur http://localhost:${PORT}`);
});
